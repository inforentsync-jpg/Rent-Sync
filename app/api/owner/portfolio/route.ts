import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { prisma, withDatabaseRetry } from "@/lib/database";
import { buildArchivedAgreementData } from "@/lib/agreement-archive";
import {
  createDevAgreement,
  createDevAsset,
  createDevCompany,
  createDevOwnerBuilding,
  createDevTenant,
  assignDevTenantAsset,
  DevPortfolioConflictError,
  deleteDevPortfolioItem,
  DevAgreementConflictError,
  getDevOwnerPortfolio,
  deleteDevPortfolioItems,
  updateDevAsset,
  updateDevAgreement,
  updateDevPortfolioItem,
} from "@/lib/dev-store";
import { getOwnerSession } from "@/lib/session";
import { hasValidElevenMonthTerm } from "@/lib/rental-agreement";
import { getRenewalAgreementTerm } from "@/lib/agreement-year";
import { shouldUseDatabase } from "@/lib/storage-mode";
import { formatPartyAddress, PARTY_ADDRESS_LIMITS } from "@/lib/party-address";
import {
  normalizeTenantAadhaarNumber,
  resolveTenantAadhaarNumber,
  TenantAadhaarError,
} from "@/lib/tenant-aadhaar";
import {
  syncAgreementAmountsFromAssets,
} from "@/lib/agreement-amounts";
import { uppercaseBusinessText } from "@/lib/uppercase-business-text";
import {
  addAgreementDuration,
  DEFAULT_AGREEMENT_DURATION_UNIT,
  DEFAULT_AGREEMENT_DURATION_VALUE,
  hasValidAgreementDurationTerm,
  isAgreementDurationUnit,
  isValidAgreementDuration,
  isValidIsoDate,
} from "@/lib/agreement-duration";

type PortfolioInput = Record<string, unknown>;

class PortfolioConflictError extends Error {}
class PortfolioNotFoundError extends Error {}

function isRecord(value: unknown): value is PortfolioInput {
  return value !== null && typeof value === "object";
}

function text(input: PortfolioInput, key: string, maxLength = 255) {
  const value = input[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : null;
}

function optionalText(input: PortfolioInput, key: string, maxLength: number) {
  if (input[key] === undefined || input[key] === null) return null;
  if (typeof input[key] !== "string") return undefined;
  const value = input[key].trim();
  if (!value) return null;
  return value.length <= maxLength ? value : undefined;
}

function photoDataUrl(input: PortfolioInput) {
  const value = optionalText(input, "photoDataUrl", 1_500_000);
  if (value === null || value === undefined) return value;
  return /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
    ? value
    : undefined;
}

function positiveAmount(input: PortfolioInput, key: string, allowZero = false) {
  const value = input[key];
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (allowZero ? value < 0 : value <= 0) return null;
  return value;
}

function agreementSettings(input: PortfolioInput) {
  const unit = input.agreementDurationUnit === undefined
    ? DEFAULT_AGREEMENT_DURATION_UNIT
    : isAgreementDurationUnit(input.agreementDurationUnit)
      ? input.agreementDurationUnit
      : null;
  const value = input.agreementDurationValue === undefined
    ? DEFAULT_AGREEMENT_DURATION_VALUE
    : input.agreementDurationValue;
  const startDate = optionalText(input, "agreementStartDate", 10);
  if (
    !unit ||
    typeof value !== "number" ||
    !isValidAgreementDuration(value, unit) ||
    (startDate !== undefined && startDate !== null && !isValidIsoDate(startDate))
  ) {
    return null;
  }
  return { unit, value, startDate };
}

export async function GET() {
  const session = await getOwnerSession();
  if (!session) {
    return NextResponse.json({ error: "Owner sign-in is required." }, { status: 401 });
  }

  if (!shouldUseDatabase()) {
    try {
      const portfolio = await getDevOwnerPortfolio(session.mobileNumber);
      if (!portfolio) {
        return NextResponse.json({ error: "Owner account was not found." }, { status: 404 });
      }
      return NextResponse.json(portfolio, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      console.error("Unable to load owner portfolio.", error);
      return NextResponse.json({ error: "Unable to load your portfolio." }, { status: 503 });
    }
  }

  try {
    const owner = await withDatabaseRetry(() =>
      prisma.propertyOwner.findUnique({
        where: { mobileNumber: session.mobileNumber },
        include: {
          companies: {
            orderBy: { createdAt: "desc" },
            include: {
              buildings: {
                orderBy: { createdAt: "desc" },
                include: {
                  assets: {
                    orderBy: { createdAt: "desc" },
                    include: {
                      tenants: { include: { tenant: true } },
                      agreements: {
                        orderBy: { startDate: "desc" },
                        include: { mergedMembers: { select: { assetId: true } } },
                      },
                      termTemplates: {
                        orderBy: { template: { name: "asc" } },
                        include: {
                          template: { include: { items: { orderBy: { position: "asc" } } } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          buildings: {
            where: { companyId: null },
            orderBy: { createdAt: "desc" },
            include: {
              assets: {
                orderBy: { createdAt: "desc" },
                include: {
                  tenants: { include: { tenant: true } },
                  agreements: {
                    orderBy: { startDate: "desc" },
                    include: { mergedMembers: { select: { assetId: true } } },
                  },
                  termTemplates: {
                    orderBy: { template: { name: "asc" } },
                    include: {
                      template: { include: { items: { orderBy: { position: "asc" } } } },
                    },
                  },
                },
              },
            },
          },
          tenants: { orderBy: { createdAt: "desc" } },
          termTemplates: {
            orderBy: { createdAt: "desc" },
            include: {
              items: { orderBy: { position: "asc" } },
              assets: { select: { assetId: true } },
            },
          },
        },
      }),
    );
    if (!owner) {
      return NextResponse.json({ error: "Owner account was not found." }, { status: 404 });
    }
    const { passwordHash: _passwordHash, ...ownerResponse } = owner;
    void _passwordHash;
    const deletedAgreements = await prisma.archivedRentalAgreement.findMany({
      where: { ownerId: owner.id },
      orderBy: { archivedAt: "desc" },
    });
    const buildings = [
      ...owner.companies.flatMap((company) =>
        company.buildings.map((building) => ({ ...building, companyId: company.id })),
      ),
      ...owner.buildings,
    ];
    const assets = buildings.flatMap((building) =>
      building.assets.map((asset) => ({
        ...asset,
        buildingId: building.id,
        tenantIds: asset.tenants.map((link) => link.tenantId),
        termTemplates: asset.termTemplates.map(({ template }) => template),
      })),
    );
    const agreements = assets.flatMap((asset) =>
      asset.agreements
        .filter((agreement) => !agreement.mergedIntoAgreementId)
        .map((agreement) => {
          const mergedAssetIds = [...new Set(agreement.mergedMembers.map((member) => member.assetId))];
          const includedAssets = [
            asset,
            ...assets.filter((entry) => mergedAssetIds.includes(entry.id)),
          ];
          return {
            ...agreement,
            assetId: asset.id,
            mergedAssetIds,
            agreementDurationUnit: asset.agreementDurationUnit,
            agreementDurationValue: asset.agreementDurationValue,
            templateTerms: includedAssets.flatMap((entry) =>
              entry.termTemplates.map((template) => ({
                templateId: template.id,
                heading: template.name,
                items: template.items.map(({ id, position, text, importantObligation }) => ({
                  id,
                  position,
                  text,
                  importantObligation,
                })),
              })),
            ),
          };
        }),
    );
    const tenants = owner.tenants.map(({ publicShareTokenHash, ...tenant }) => ({
      ...tenant,
      publicShareEnabled: Boolean(publicShareTokenHash),
      assetIds: assets
        .filter((asset) => asset.tenantIds.includes(tenant.id))
        .map((asset) => asset.id),
    }));
    return NextResponse.json({
      owner: ownerResponse,
      companies: owner.companies.map((company) => ({
        id: company.id,
        ownerId: company.ownerId,
        name: company.name,
        createdAt: company.createdAt,
        updatedAt: company.updatedAt,
      })),
      buildings: buildings.map((building) => ({
        id: building.id,
        companyId: building.companyId,
        name: building.name,
        address: building.address,
        city: building.city,
        state: building.state,
        postalCode: building.postalCode,
        panchayat: building.panchayat ?? null,
        ownerId: building.ownerId,
        ownerName: building.ownerName,
        ownerMobile: building.ownerMobile,
        createdAt: building.createdAt,
        updatedAt: building.updatedAt,
      })),
      assets: assets.map((asset) => {
        const latestAgreement = [...asset.agreements]
          .filter((agreement) => !agreement.mergedIntoAgreementId && agreement.status === "ACTIVE")
          .sort((left, right) => {
            const yearDifference = right.agreementYear - left.agreementYear;
            if (yearDifference !== 0) return yearDifference;
            return new Date(right.startDate).getTime() - new Date(left.startDate).getTime();
          })[0];
        return {
        id: asset.id,
        buildingId: asset.buildingId,
        buildingName: buildings.find((building) => building.id === asset.buildingId)?.name ?? "",
        name: asset.name,
        assetType: asset.assetType,
        unitNumber: asset.unitNumber,
        roomNumber: asset.roomNumber ?? null,
        monthlyRent: asset.monthlyRent,
        securityDeposit: latestAgreement?.securityDeposit ?? asset.securityDeposit,
        externalBuildingId: asset.externalBuildingId ?? null,
        ward: asset.ward ?? null,
        agreementDurationUnit: asset.agreementDurationUnit,
        agreementDurationValue: asset.agreementDurationValue,
        agreementStartDate: asset.agreementStartDate ?? null,
        ksmartBuildingId: asset.ksmartBuildingId ?? null,
        ksrbId: asset.ksrbId ?? null,
        templateIds: asset.termTemplates.map(({ id }) => id),
        createdAt: asset.createdAt,
        updatedAt: asset.updatedAt,
        };
      }),
      tenants,
      agreements,
      deletedAgreements: deletedAgreements.map(({ templateTerms, ...agreement }) => ({
        ...agreement,
        templateTerms: JSON.parse(templateTerms),
      })),
      termsTemplates: owner.termTemplates.map(({ assets: mappedAssets, ...template }) => ({
        ...template,
        assetIds: mappedAssets.map(({ assetId }) => assetId),
      })),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Unable to load database owner portfolio.", error);
    return NextResponse.json(
      { error: "Unable to load your portfolio. Check the database connection and migrations." },
      { status: 503 },
    );
  }
}

export async function POST(request: Request) {
  const session = await getOwnerSession();
  if (!session) {
    return NextResponse.json({ error: "Owner sign-in is required." }, { status: 401 });
  }
  let body: unknown;
  try {
    body = uppercaseBusinessText(await request.json());
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  if (!isRecord(body)) {
    return NextResponse.json({ error: "Invalid portfolio request." }, { status: 400 });
  }
  const kind = text(body, "kind", 20);

  if (kind === "assign-asset") {
    const tenantId = text(body, "tenantId", 100);
    const assetId = text(body, "assetId", 100);
    const startDate = text(body, "startDate", 10);
    if (!tenantId || !assetId || !startDate || !isValidIsoDate(startDate)) {
      return NextResponse.json(
        { error: "Select an available asset and enter a valid agreement start date." },
        { status: 400 },
      );
    }

    if (!shouldUseDatabase()) {
      try {
        const portfolio = await getDevOwnerPortfolio(session.mobileNumber);
        if (
          !portfolio?.tenants.some((tenant) => tenant.id === tenantId) ||
          !portfolio.assets.some((asset) => asset.id === assetId)
        ) {
          return NextResponse.json(
            { error: "Tenant or asset not found in your account." },
            { status: 404 },
          );
        }
        const result = await assignDevTenantAsset(
          session.mobileNumber,
          tenantId,
          assetId,
          startDate,
        );
        return NextResponse.json(result, { status: 201 });
      } catch (error) {
        if (error instanceof DevAgreementConflictError) {
          return NextResponse.json({ error: error.message }, { status: 409 });
        }
        console.error("Unable to assign local owner asset to tenant.", error);
        return NextResponse.json(
          { error: error instanceof Error ? error.message : "Unable to assign this asset." },
          { status: 400 },
        );
      }
    }

    try {
      const owner = await prisma.propertyOwner.findUnique({
        where: { mobileNumber: session.mobileNumber },
        select: { id: true },
      });
      if (!owner) return NextResponse.json({ error: "Owner account was not found." }, { status: 404 });

      const result = await prisma.$transaction(async (transaction) => {
        const tenant = await transaction.tenant.findFirst({
          where: { id: tenantId, ownerId: owner.id },
          select: { id: true },
        });
        const asset = await transaction.asset.findFirst({
          where: { id: assetId, building: { ownerId: owner.id } },
        });
        if (!tenant || !asset) {
          throw new PortfolioNotFoundError("Tenant or asset not found in your account.");
        }
        const existingAssignment = await transaction.assetTenant.findFirst({
          where: { assetId },
          select: { id: true },
        });
        if (existingAssignment) {
          throw new PortfolioConflictError("This unit is already assigned to a tenant.");
        }

        const durationUnit = asset.agreementDurationUnit === "YEAR" ? "YEAR" : "MONTH";
        const endDate = addAgreementDuration(startDate, durationUnit, asset.agreementDurationValue);
        if (!endDate) throw new PortfolioConflictError("Choose a valid agreement start date.");
        const startsAt = new Date(`${startDate}T00:00:00.000Z`);
        const endsAt = new Date(`${endDate}T00:00:00.000Z`);
        const agreementYear = Number(startDate.slice(0, 4));
        const existingAgreement = await transaction.rentalAgreement.findFirst({
          where: {
            assetId,
            tenantId,
            agreementYear,
            status: { not: "CANCELLED" },
            mergedIntoAgreementId: null,
          },
          select: { id: true },
        });
        if (existingAgreement) {
          throw new PortfolioConflictError(
            "An agreement already exists for this tenant, asset, and year.",
          );
        }
        const overlappingAgreement = await transaction.rentalAgreement.findFirst({
          where: {
            assetId,
            status: "ACTIVE",
            startDate: { lte: endsAt },
            endDate: { gte: startsAt },
          },
          select: { id: true },
        });
        if (overlappingAgreement) {
          throw new PortfolioConflictError("This asset already has an agreement for those dates.");
        }

        await transaction.assetTenant.create({ data: { assetId, tenantId } });
        const agreement = await transaction.rentalAgreement.create({
          data: {
            agreementNumber: `RS-${agreementYear}-${randomUUID().slice(0, 8).toUpperCase()}`,
            assetId,
            tenantId,
            agreementYear,
            startDate: startsAt,
            endDate: endsAt,
            monthlyRent: asset.monthlyRent,
            securityDeposit: asset.securityDeposit,
            terms: "",
            importantTerms: "",
            status: "ACTIVE",
          },
        });

        const renewalTerm = getRenewalAgreementTerm(
          startDate,
          endDate,
          new Date(),
          durationUnit,
          asset.agreementDurationValue,
        );
        let renewalAgreement = null;
        if (renewalTerm) {
          const existingRenewal = await transaction.rentalAgreement.findFirst({
            where: {
              assetId,
              tenantId,
              agreementYear: renewalTerm.year,
              status: { not: "CANCELLED" },
              mergedIntoAgreementId: null,
            },
            select: { id: true },
          });
          if (!existingRenewal) {
            renewalAgreement = await transaction.rentalAgreement.create({
              data: {
                agreementNumber: `RS-${renewalTerm.year}-${randomUUID().slice(0, 8).toUpperCase()}`,
                assetId,
                tenantId,
                agreementYear: renewalTerm.year,
                startDate: new Date(`${renewalTerm.startDate}T00:00:00.000Z`),
                endDate: new Date(`${renewalTerm.endDate}T00:00:00.000Z`),
                monthlyRent: asset.monthlyRent,
                securityDeposit: asset.securityDeposit,
                terms: "",
                importantTerms: "",
                status: "ACTIVE",
              },
            });
          }
        }
        return { agreement, renewalAgreement };
      });
      return NextResponse.json(result, { status: 201 });
    } catch (error) {
      if (error instanceof PortfolioConflictError) {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      if (error instanceof PortfolioNotFoundError) {
        return NextResponse.json({ error: error.message }, { status: 404 });
      }
      if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
        return NextResponse.json(
          { error: "An agreement or assignment already exists for this asset." },
          { status: 409 },
        );
      }
      console.error("Unable to assign database owner asset to tenant.", error);
      return NextResponse.json(
        { error: "Unable to assign this asset. Check the database connection and migrations." },
        { status: 503 },
      );
    }
  }

  if (kind === "agreement") {
    const assetId = text(body, "assetId", 100);
    const tenantId = text(body, "tenantId", 100);
    const startDate = text(body, "startDate", 10);
    const endDate = text(body, "endDate", 10);
    const terms = typeof body.terms === "string" ? body.terms.trim() : "";
    if (
      !assetId ||
      !tenantId ||
      !startDate ||
      !endDate ||
      !isValidIsoDate(startDate) ||
      !isValidIsoDate(endDate)
    ) {
      return NextResponse.json(
        { error: "Select an asset and tenant, and enter valid agreement dates." },
        { status: 400 },
      );
    }
    if (terms.length > 2000) {
      return NextResponse.json({ error: "Agreement notes must be 2,000 characters or fewer." }, { status: 400 });
    }

    if (!shouldUseDatabase()) {
      try {
        const portfolio = await getDevOwnerPortfolio(session.mobileNumber);
        const asset = portfolio?.assets.find((entry) => entry.id === assetId);
        const tenant = portfolio?.tenants.find(
          (entry) => entry.id === tenantId && entry.assetIds.includes(assetId),
        );
        if (!asset || !tenant) {
          return NextResponse.json(
            { error: "Choose an asset and a tenant assigned to that asset in your account." },
            { status: 404 },
          );
        }
        if (!hasValidAgreementDurationTerm(
          startDate,
          endDate,
          asset.agreementDurationUnit,
          asset.agreementDurationValue,
        )) {
          return NextResponse.json(
            { error: "The end date must match the duration configured for this asset." },
            { status: 400 },
          );
        }
        const agreement = await createDevAgreement({
          assetId,
          tenantId: tenant.id,
          startDate,
          endDate,
          terms,
        });
        return NextResponse.json({ agreement }, { status: 201 });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to create agreement.";
        console.error("Unable to create local owner rental agreement.", error);
        return NextResponse.json(
          { error: message },
          { status: error instanceof DevAgreementConflictError ? 409 : 400 },
        );
      }
    }

    try {
      const owner = await prisma.propertyOwner.findUnique({
        where: { mobileNumber: session.mobileNumber },
        select: { id: true },
      });
      if (!owner) return NextResponse.json({ error: "Owner account was not found." }, { status: 404 });

      const asset = await prisma.asset.findFirst({
        where: {
          id: assetId,
          building: { ownerId: owner.id },
          tenants: { some: { tenantId } },
        },
      });
      if (!asset) {
        return NextResponse.json(
          { error: "Choose an asset and a tenant assigned to that asset in your account." },
          { status: 404 },
        );
      }
      if (!hasValidAgreementDurationTerm(
        startDate,
        endDate,
        asset.agreementDurationUnit === "YEAR" ? "YEAR" : "MONTH",
        asset.agreementDurationValue,
      )) {
        return NextResponse.json(
          { error: "The end date must match the duration configured for this asset." },
          { status: 400 },
        );
      }

      const startsAt = new Date(`${startDate}T00:00:00.000Z`);
      const endsAt = new Date(`${endDate}T00:00:00.000Z`);
      const agreementYear = Number(startDate.slice(0, 4));
      const agreementForYear = await prisma.rentalAgreement.findFirst({
        where: { assetId, tenantId, agreementYear, status: { not: "CANCELLED" }, mergedIntoAgreementId: null },
        select: { id: true },
      });
      if (agreementForYear) {
        return NextResponse.json(
          { error: "An agreement already exists for this tenant, asset, and year." },
          { status: 409 },
        );
      }
      const overlappingAgreement = await prisma.rentalAgreement.findFirst({
        where: {
          assetId,
          status: "ACTIVE",
          startDate: { lte: endsAt },
          endDate: { gte: startsAt },
        },
        select: { id: true },
      });
      if (overlappingAgreement) {
        return NextResponse.json(
          { error: "This asset already has an agreement for those dates." },
          { status: 409 },
        );
      }

      const agreement = await prisma.rentalAgreement.create({
        data: {
          agreementNumber: `RS-${new Date().getFullYear()}-${randomUUID().slice(0, 8).toUpperCase()}`,
          assetId,
          tenantId,
          agreementYear,
          startDate: startsAt,
          endDate: endsAt,
          monthlyRent: asset.monthlyRent,
          securityDeposit: asset.securityDeposit,
          terms,
          importantTerms: "",
          status: "ACTIVE",
        },
      });
      return NextResponse.json({ agreement }, { status: 201 });
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "P2002"
      ) {
        return NextResponse.json(
          { error: "An agreement already exists for this tenant, asset, and year." },
          { status: 409 },
        );
      }
      console.error("Unable to create database owner rental agreement.", error);
      return NextResponse.json(
        { error: "Unable to create agreement. Check the database connection and migrations." },
        { status: 503 },
      );
    }
  }

  if (!shouldUseDatabase()) {
    try {
      if (kind === "company") {
        const name = text(body, "name", 160);
        if (!name) return NextResponse.json({ error: "Enter a company name." }, { status: 400 });
        const company = await createDevCompany(session.mobileNumber, name);
        return NextResponse.json({ company }, { status: 201 });
      }
      if (kind === "building") {
        const companyId = text(body, "companyId", 100);
        const name = text(body, "name", 160);
        const address = text(body, "address");
        const city = text(body, "city", 100);
        const state = text(body, "state", 100);
        const postalCode = text(body, "postalCode", 12);
        const panchayat = optionalText(body, "panchayat", 120);
        if (!companyId || !name || !address || !city || !state || !postalCode) {
          return NextResponse.json({ error: "Complete all building fields." }, { status: 400 });
        }
        if (panchayat === undefined) return NextResponse.json({ error: "Check the building panchayat." }, { status: 400 });
        const building = await createDevOwnerBuilding(session.mobileNumber, companyId, {
          name,
          address,
          city,
          state,
          postalCode,
          panchayat,
        });
        return NextResponse.json({ building }, { status: 201 });
      }
      if (kind === "asset") {
        const buildingId = text(body, "buildingId", 100);
        const name = text(body, "name", 120);
        const assetType = text(body, "assetType", 60);
        const unitNumber = text(body, "unitNumber", 40);
        const monthlyRent = positiveAmount(body, "monthlyRent", true);
        const securityDeposit = positiveAmount(body, "securityDeposit", true);
        const externalBuildingId = text(body, "externalBuildingId", 40);
        const ward = optionalText(body, "ward", 20);
        const roomNumber = optionalText(body, "roomNumber", 40);
        const ksmartBuildingId = optionalText(body, "ksmartBuildingId", 60);
        const ksrbId = optionalText(body, "ksrbId", 60);
        const settings = agreementSettings(body);
        if (
          !buildingId ||
          !name ||
          !assetType ||
          !unitNumber ||
          monthlyRent === null ||
          securityDeposit === null ||
          ward === undefined ||
          roomNumber === undefined ||
          ksmartBuildingId === undefined ||
          ksrbId === undefined ||
          !settings
        ) {
          return NextResponse.json({ error: "Complete asset details and provide valid rent, deposit, and agreement duration." }, { status: 400 });
        }
        const asset = await createDevAsset(session.mobileNumber, {
          buildingId,
          name,
          assetType,
          unitNumber,
          monthlyRent,
          securityDeposit,
          agreementDurationUnit: settings.unit,
          agreementDurationValue: settings.value,
          agreementStartDate: settings.startDate ?? null,
          externalBuildingId,
          ward,
          roomNumber,
          ksmartBuildingId,
          ksrbId,
        });
        return NextResponse.json({ asset }, { status: 201 });
      }
      if (kind === "tenant") {
        const assetId = text(body, "assetId", 100);
        const fullName = text(body, "fullName", 120);
        const rawMobile = text(body, "mobileNumber", 20);
        const mobileNumber = rawMobile?.replace(/\D/g, "");
        const startDate = text(body, "startDate", 10);
        const businessName = optionalText(body, "businessName", 160);
        const businessNature = optionalText(body, "businessNature", 160);
        const addressLine1 = optionalText(body, "addressLine1", PARTY_ADDRESS_LIMITS.addressLine1);
        const addressLine2 = optionalText(body, "addressLine2", PARTY_ADDRESS_LIMITS.addressLine2);
        const district = optionalText(body, "district", PARTY_ADDRESS_LIMITS.district);
        const state = optionalText(body, "state", PARTY_ADDRESS_LIMITS.state);
        const city = optionalText(body, "city", PARTY_ADDRESS_LIMITS.city);
        const postalCode = optionalText(body, "postalCode", PARTY_ADDRESS_LIMITS.postalCode);
        const legacyFullAddress = optionalText(body, "fullAddress", 2000);
        const fullAddress = formatPartyAddress({ addressLine1, addressLine2, district, state, city, postalCode }) || legacyFullAddress;
        const rawAadhaarNumber = optionalText(body, "aadhaarNumber", 20);
        const aadhaarNumber = rawAadhaarNumber === null || rawAadhaarNumber === undefined
          ? rawAadhaarNumber
          : normalizeTenantAadhaarNumber(rawAadhaarNumber);
        const fatherName = optionalText(body, "fatherName", 120);
        const email = optionalText(body, "email", 254);
        const photo = photoDataUrl(body);
        if (!fullName || (startDate && !assetId) ||
          (startDate && !isValidIsoDate(startDate)) ||
          (mobileNumber && !/^\d{10,15}$/.test(mobileNumber))) {
          return NextResponse.json({ error: "Enter a tenant name. Select an asset before adding an agreement start date. If provided, the mobile number must be valid." }, { status: 400 });
        }
        if (businessName === undefined || businessNature === undefined || addressLine1 === undefined || addressLine2 === undefined ||
          district === undefined || state === undefined || city === undefined || postalCode === undefined ||
          legacyFullAddress === undefined || aadhaarNumber === undefined ||
          (aadhaarNumber && !/^\d{12}$/.test(aadhaarNumber)) ||
          fatherName === undefined || email === undefined || photo === undefined ||
          (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
          return NextResponse.json({ error: "Check the optional tenant KYC details and photo." }, { status: 400 });
        }
        const tenant = await createDevTenant(
          session.mobileNumber,
          assetId,
          fullName,
          mobileNumber ?? null,
          startDate,
          {
            businessName, businessNature, fullAddress: fullAddress ?? null, aadhaarNumber, fatherName, email, photoDataUrl: photo,
            addressLine1: addressLine1 ?? null,
            addressLine2: addressLine2 ?? null,
            district: district ?? null,
            state: state ?? null,
            city: city ?? null,
            postalCode: postalCode ?? null,
          },
        );
        return NextResponse.json({ tenant }, { status: 201 });
      }
      return NextResponse.json({ error: "Unknown portfolio item type." }, { status: 400 });
    } catch (error) {
      if (error instanceof TenantAadhaarError) {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      if (error && typeof error === "object" && "code" in error && error.code === "P2034") {
        return NextResponse.json(
          { error: "Tenant details changed while saving. Refresh the page and try again." },
          { status: 409 },
        );
      }
      const message = error instanceof Error ? error.message : "Unable to save portfolio item.";
      console.error("Unable to save local owner portfolio item.", error);
      return NextResponse.json({ error: message }, { status: 400 });
    }
  }

  try {
    const owner = await prisma.propertyOwner.findUnique({
      where: { mobileNumber: session.mobileNumber },
      select: { id: true },
    });
    if (!owner) return NextResponse.json({ error: "Owner account was not found." }, { status: 404 });

    if (kind === "company") {
      const name = text(body, "name", 160);
      if (!name) return NextResponse.json({ error: "Enter a company name." }, { status: 400 });
      const company = await prisma.company.create({ data: { ownerId: owner.id, name } });
      return NextResponse.json({ company }, { status: 201 });
    }
    if (kind === "building") {
      const companyId = text(body, "companyId", 100);
      const name = text(body, "name", 160);
      const address = text(body, "address");
      const city = text(body, "city", 100);
      const state = text(body, "state", 100);
      const postalCode = text(body, "postalCode", 12);
      const panchayat = optionalText(body, "panchayat", 120);
      if (!companyId || !name || !address || !city || !state || !postalCode) {
        return NextResponse.json({ error: "Complete all building fields." }, { status: 400 });
      }
      if (panchayat === undefined) return NextResponse.json({ error: "Check the building panchayat." }, { status: 400 });
      const company = await prisma.company.findFirst({ where: { id: companyId, ownerId: owner.id } });
      if (!company) return NextResponse.json({ error: "Company not found in your account." }, { status: 404 });
      const building = await prisma.building.create({
        data: {
          name,
          address,
          city,
          state,
          postalCode,
          panchayat,
          ownerId: owner.id,
          ownerName: (await prisma.propertyOwner.findUniqueOrThrow({ where: { id: owner.id }, select: { fullName: true } })).fullName,
          ownerMobile: session.mobileNumber,
          companyId,
        },
      });
      return NextResponse.json({ building }, { status: 201 });
    }
    if (kind === "asset") {
      const buildingId = text(body, "buildingId", 100);
      const name = text(body, "name", 120);
      const assetType = text(body, "assetType", 60);
      const unitNumber = text(body, "unitNumber", 40);
      const monthlyRent = positiveAmount(body, "monthlyRent", true);
      const securityDeposit = positiveAmount(body, "securityDeposit", true);
      const externalBuildingId = text(body, "externalBuildingId", 40);
      const ward = optionalText(body, "ward", 20);
      const roomNumber = optionalText(body, "roomNumber", 40);
      const ksmartBuildingId = optionalText(body, "ksmartBuildingId", 60);
      const ksrbId = optionalText(body, "ksrbId", 60);
      const settings = agreementSettings(body);
      if (!buildingId || !name || !assetType || !unitNumber || monthlyRent === null || securityDeposit === null ||
        ward === undefined ||
        roomNumber === undefined || ksmartBuildingId === undefined || ksrbId === undefined ||
        !settings) {
        return NextResponse.json({ error: "Complete asset details and provide valid rent, deposit, and agreement duration." }, { status: 400 });
      }
      const building = await prisma.building.findFirst({ where: { id: buildingId, ownerId: owner.id } });
      if (!building) return NextResponse.json({ error: "Building not found in your account." }, { status: 404 });
      const asset = await prisma.asset.create({ data: {
        buildingId, name, assetType, unitNumber, roomNumber, monthlyRent, securityDeposit,
        externalBuildingId, ward, ksmartBuildingId, ksrbId,
        agreementDurationUnit: settings.unit,
        agreementDurationValue: settings.value,
        agreementStartDate: settings.startDate ? new Date(`${settings.startDate}T00:00:00.000Z`) : null,
      } });
      return NextResponse.json({ asset }, { status: 201 });
    }
    if (kind === "tenant") {
      const assetId = text(body, "assetId", 100);
      const fullName = text(body, "fullName", 120);
      const rawMobile = text(body, "mobileNumber", 20);
      const mobileNumber = rawMobile?.replace(/\D/g, "");
      const startDate = text(body, "startDate", 10);
      const businessName = optionalText(body, "businessName", 160);
      const businessNature = optionalText(body, "businessNature", 160);
      const addressLine1 = optionalText(body, "addressLine1", PARTY_ADDRESS_LIMITS.addressLine1);
      const addressLine2 = optionalText(body, "addressLine2", PARTY_ADDRESS_LIMITS.addressLine2);
      const district = optionalText(body, "district", PARTY_ADDRESS_LIMITS.district);
      const state = optionalText(body, "state", PARTY_ADDRESS_LIMITS.state);
      const city = optionalText(body, "city", PARTY_ADDRESS_LIMITS.city);
      const postalCode = optionalText(body, "postalCode", PARTY_ADDRESS_LIMITS.postalCode);
      const legacyFullAddress = optionalText(body, "fullAddress", 2000);
      const fullAddress = formatPartyAddress({ addressLine1, addressLine2, district, state, city, postalCode }) || legacyFullAddress;
      const rawAadhaarNumber = optionalText(body, "aadhaarNumber", 20);
      const aadhaarNumber = rawAadhaarNumber === null || rawAadhaarNumber === undefined
        ? rawAadhaarNumber
        : normalizeTenantAadhaarNumber(rawAadhaarNumber);
      const fatherName = optionalText(body, "fatherName", 120);
      const email = optionalText(body, "email", 254);
      const photo = photoDataUrl(body);
      if (!fullName || (startDate && !assetId) ||
        (startDate && !isValidIsoDate(startDate)) ||
        (mobileNumber && !/^\d{10,15}$/.test(mobileNumber))) {
        return NextResponse.json({ error: "Enter a tenant name. Select an asset before adding an agreement start date. If provided, the mobile number must be valid." }, { status: 400 });
      }
      if (businessName === undefined || businessNature === undefined || addressLine1 === undefined || addressLine2 === undefined ||
        district === undefined || state === undefined || city === undefined || postalCode === undefined ||
        legacyFullAddress === undefined || aadhaarNumber === undefined ||
        (aadhaarNumber && !/^\d{12}$/.test(aadhaarNumber)) ||
        fatherName === undefined || email === undefined || photo === undefined ||
        (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        return NextResponse.json({ error: "Check the optional tenant KYC details and photo." }, { status: 400 });
      }
      const tenantData = {
        fullName,
        mobileNumber: mobileNumber || null,
        businessName,
        businessNature,
        fullAddress,
        addressLine1,
        addressLine2,
        district,
        state,
        city,
        postalCode,
        aadhaarNumber,
        fatherName,
        email,
        photoDataUrl: photo,
      };
      if (assetId) {
        const selectedAsset = await prisma.asset.findFirst({
          where: { id: assetId, building: { ownerId: owner.id } },
        });
        if (!selectedAsset) {
          return NextResponse.json({ error: "Asset not found in your account." }, { status: 404 });
        }
        const existingAssignment = await prisma.assetTenant.findFirst({
          where: { assetId },
          select: { tenantId: true },
        });
        if (existingAssignment) {
          const existingAssignmentTenant = existingAssignment.tenantId;
          const existingTenantByMobile = mobileNumber
            ? await prisma.tenant.findUnique({ where: { mobileNumber }, select: { id: true } })
            : null;
          if (!existingTenantByMobile || existingTenantByMobile.id !== existingAssignmentTenant) {
            return NextResponse.json({ error: "This unit is already assigned to a tenant." }, { status: 409 });
          }
        }
      }
      if (!assetId || !startDate) {
        const tenant = await prisma.$transaction(async (transaction) => {
          const existingTenant = mobileNumber
            ? await transaction.tenant.findUnique({ where: { mobileNumber } })
            : null;
          if (existingTenant?.ownerId && existingTenant.ownerId !== owner.id) {
            throw new PortfolioConflictError("This mobile number is already registered with a different owner.");
          }
          const resolvedAadhaarNumber = await resolveTenantAadhaarNumber(
            transaction,
            tenantData.aadhaarNumber,
            existingTenant?.aadhaarNumber,
            existingTenant?.id,
          );
          if (assetId) {
            const existingAssignment = await transaction.assetTenant.findFirst({
              where: { assetId },
              select: { tenantId: true },
            });
            if (existingAssignment && existingAssignment.tenantId !== existingTenant?.id) {
              throw new PortfolioConflictError("This unit is already assigned to a tenant.");
            }
            const today = new Date();
            today.setUTCHours(0, 0, 0, 0);
            const activeAgreement = await transaction.rentalAgreement.findFirst({
              where: { assetId, status: "ACTIVE", endDate: { gte: today } },
              select: { id: true },
            });
            if (activeAgreement) {
              throw new PortfolioConflictError("This asset has an active rental agreement and cannot be reassigned yet.");
            }
          }

          const tenant = existingTenant
            ? await transaction.tenant.update({
                where: { id: existingTenant.id },
                data: {
                  ...tenantData,
                  aadhaarNumber: resolvedAadhaarNumber,
                  ownerId: owner.id,
                },
              })
            : await transaction.tenant.create({
                data: { ownerId: owner.id, ...tenantData, aadhaarNumber: resolvedAadhaarNumber },
              });
          if (assetId) {
            await transaction.assetTenant.upsert({
              where: { assetId_tenantId: { assetId, tenantId: tenant.id } },
              update: {},
              create: { assetId, tenantId: tenant.id },
            });
          }
          return tenant;
        }, { isolationLevel: "Serializable" });
        return NextResponse.json({ tenant }, { status: 201 });
      }
      const asset = await prisma.asset.findFirst({
        where: { id: assetId, building: { ownerId: owner.id } },
      });
      if (!asset) return NextResponse.json({ error: "Asset not found in your account." }, { status: 404 });
      const endDate = addAgreementDuration(
        startDate,
        asset.agreementDurationUnit === "YEAR" ? "YEAR" : "MONTH",
        asset.agreementDurationValue,
      );
      if (!endDate) return NextResponse.json({ error: "Choose a valid agreement start date." }, { status: 400 });
      const startsAt = new Date(`${startDate}T00:00:00.000Z`);
      const endsAt = new Date(`${endDate}T00:00:00.000Z`);
      const agreementYear = Number(startDate.slice(0, 4));
      const result = await prisma.$transaction(async (transaction) => {
        const existingAssignment = await transaction.assetTenant.findFirst({
          where: { assetId },
          select: { id: true },
        });
        if (existingAssignment) {
          throw new PortfolioConflictError("This unit is already assigned to a tenant.");
        }
        const existingTenant = mobileNumber
          ? await transaction.tenant.findUnique({ where: { mobileNumber } })
          : null;
        if (existingTenant?.ownerId && existingTenant.ownerId !== owner.id) {
          throw new PortfolioConflictError("This mobile number is already registered with a different owner.");
        }
        const resolvedAadhaarNumber = await resolveTenantAadhaarNumber(
          transaction,
          tenantData.aadhaarNumber,
          existingTenant?.aadhaarNumber,
          existingTenant?.id,
        );
        const tenant = existingTenant
          ? await transaction.tenant.update({
                where: { id: existingTenant.id },
                data: { ...tenantData, aadhaarNumber: resolvedAadhaarNumber, ownerId: owner.id },
              })
          : await transaction.tenant.create({
              data: { ownerId: owner.id, ...tenantData, aadhaarNumber: resolvedAadhaarNumber },
            });
        const existingAgreement = await transaction.rentalAgreement.findFirst({
          where: { assetId, tenantId: tenant.id, agreementYear, status: { not: "CANCELLED" }, mergedIntoAgreementId: null },
          select: { id: true },
        });
        if (existingAgreement) {
          throw new PortfolioConflictError("An agreement already exists for this tenant, asset, and year.");
        }
        const overlappingAgreement = await transaction.rentalAgreement.findFirst({
          where: {
            assetId,
            status: "ACTIVE",
            startDate: { lte: endsAt },
            endDate: { gte: startsAt },
          },
          select: { id: true },
        });
        if (overlappingAgreement) {
          throw new PortfolioConflictError("This asset already has an agreement for those dates.");
        }
        await transaction.assetTenant.upsert({
          where: { assetId_tenantId: { assetId, tenantId: tenant.id } },
          update: {},
          create: { assetId, tenantId: tenant.id },
        });
        const agreement = await transaction.rentalAgreement.create({
          data: {
            agreementNumber: `RS-${agreementYear}-${randomUUID().slice(0, 8).toUpperCase()}`,
            assetId,
            tenantId: tenant.id,
            agreementYear,
            startDate: startsAt,
            endDate: endsAt,
            monthlyRent: asset.monthlyRent,
            securityDeposit: asset.securityDeposit,
            terms: "",
            status: "ACTIVE",
          },
        });
        let renewalAgreement = null;
        const renewalTerm = getRenewalAgreementTerm(startDate, endDate);
        if (renewalTerm) {
          const existingRenewal = await transaction.rentalAgreement.findFirst({
            where: {
              assetId,
              tenantId: tenant.id,
              agreementYear: renewalTerm.year,
            },
            select: { id: true },
          });
          if (!existingRenewal) {
            renewalAgreement = await transaction.rentalAgreement.create({
              data: {
                agreementNumber: `RS-${renewalTerm.year}-${randomUUID().slice(0, 8).toUpperCase()}`,
                assetId,
                tenantId: tenant.id,
                agreementYear: renewalTerm.year,
                startDate: new Date(`${renewalTerm.startDate}T00:00:00.000Z`),
                endDate: new Date(`${renewalTerm.endDate}T00:00:00.000Z`),
                monthlyRent: asset.monthlyRent,
                securityDeposit: asset.securityDeposit,
                terms: "",
                status: "ACTIVE",
              },
            });
          }
        }
        return { tenant, agreement, renewalAgreement };
      }, { isolationLevel: "Serializable" });
      return NextResponse.json(result, { status: 201 });
    }

    return NextResponse.json({ error: "Unknown portfolio item type." }, { status: 400 });
  } catch (error) {
    if (error instanceof TenantAadhaarError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (error instanceof PortfolioConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (
      kind === "tenant" &&
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "P2002"
    ) {
      return NextResponse.json(
        { error: "An agreement already exists for this tenant, asset, and year." },
        { status: 409 },
      );
    }
    console.error("Unable to save database owner portfolio item.", error);
    return NextResponse.json(
      { error: "Unable to save item. Check the database connection and migrations." },
      { status: 503 },
    );
  }
}

export async function PATCH(request: Request) {
  const session = await getOwnerSession();
  if (!session) {
    return NextResponse.json({ error: "Owner sign-in is required." }, { status: 401 });
  }

  let body: unknown;
  try {
    body = uppercaseBusinessText(await request.json());
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  if (!isRecord(body)) {
    return NextResponse.json({ error: "Invalid portfolio update request." }, { status: 400 });
  }

  const kind = text(body, "kind", 20);
  if (kind === "agreement") {
    const id = text(body, "id", 100);
    const startDate = text(body, "startDate", 10);
    const endDate = text(body, "endDate", 10);
    const monthlyRent = positiveAmount(body, "monthlyRent", true);
    const securityDeposit = positiveAmount(body, "securityDeposit", true);
    const terms = typeof body.terms === "string" ? body.terms.trim() : null;
    const importantTerms = typeof body.importantTerms === "string" ? body.importantTerms.trim() : "";
    if (
      !id ||
      !startDate ||
      !endDate ||
      monthlyRent === null ||
      securityDeposit === null ||
      terms === null ||
      terms.length > 2000 ||
      importantTerms.length > 4000 ||
      !hasValidElevenMonthTerm(startDate, endDate)
    ) {
      return NextResponse.json({ error: "Enter valid 11-month agreement details." }, { status: 400 });
    }
    if (!shouldUseDatabase()) {
      try {
        const agreement = await updateDevAgreement(session.mobileNumber, id, {
          startDate,
          endDate,
          monthlyRent,
          securityDeposit,
          terms,
          importantTerms,
        });
        return NextResponse.json({ agreement });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to update agreement.";
        console.error("Unable to update local owner agreement.", error);
        return NextResponse.json(
          { error: message },
          { status: error instanceof DevAgreementConflictError ? 409 : 400 },
        );
      }
    }
    try {
      const owner = await prisma.propertyOwner.findUnique({
        where: { mobileNumber: session.mobileNumber },
        select: { id: true },
      });
      if (!owner) return NextResponse.json({ error: "Owner account was not found." }, { status: 404 });
      const agreement = await prisma.rentalAgreement.findFirst({
        where: { id, asset: { building: { ownerId: owner.id } } },
        select: {
          id: true,
          assetId: true,
          tenantId: true,
          agreementYear: true,
          status: true,
        },
      });
      if (!agreement) return NextResponse.json({ error: "Agreement not found in your account." }, { status: 404 });
      if (agreement.status !== "DRAFT" && agreement.status !== "ACTIVE") {
        return NextResponse.json({ error: "Only draft or active agreements can be edited." }, { status: 409 });
      }
      const updated = await prisma.rentalAgreement.update({
        where: { id },
        data: {
          startDate: new Date(`${startDate}T00:00:00.000Z`),
          endDate: new Date(`${endDate}T00:00:00.000Z`),
          agreementYear: Number(startDate.slice(0, 4)),
          monthlyRent,
          securityDeposit,
          terms,
          importantTerms,
          status: "ACTIVE",
        },
      });
      return NextResponse.json({ agreement: updated });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
        return NextResponse.json({ error: "An agreement already exists for this tenant, unit, and year." }, { status: 409 });
      }
      console.error("Unable to update database owner agreement.", error);
      return NextResponse.json({ error: "Unable to update agreement. Check the database connection." }, { status: 503 });
    }
  }
  if (kind === "company" || kind === "building" || kind === "tenant") {
    const id = text(body, "id", 100);
    if (!id) return NextResponse.json({ error: "Choose an item to update." }, { status: 400 });
    const input: Record<string, string | null> = {};

    if (kind === "company") {
      const name = text(body, "name", 160);
      if (!name) return NextResponse.json({ error: "Enter a company name." }, { status: 400 });
      input.name = name;
    } else if (kind === "building") {
      const companyId = text(body, "companyId", 100);
      const name = text(body, "name", 160);
      const address = text(body, "address");
      const city = text(body, "city", 100);
      const state = text(body, "state", 100);
      const postalCode = text(body, "postalCode", 12);
      const panchayat = optionalText(body, "panchayat", 120);
      if (!companyId || !name || !address || !city || !state || !postalCode || panchayat === undefined) {
        return NextResponse.json({ error: "Complete all property fields." }, { status: 400 });
      }
      Object.assign(input, { companyId, name, address, city, state, postalCode, panchayat });
    } else {
      const fullName = text(body, "fullName", 120);
      const rawMobile = body.mobileNumber;
      if (!fullName || (rawMobile !== null && rawMobile !== undefined && typeof rawMobile !== "string")) {
        return NextResponse.json({ error: "Enter the tenant name and a valid mobile number." }, { status: 400 });
      }
      const mobileNumber = typeof rawMobile === "string" ? rawMobile.replace(/\D/g, "") : "";
      if (mobileNumber && !/^\d{10,15}$/.test(mobileNumber)) {
        return NextResponse.json({ error: "Enter a valid tenant mobile number." }, { status: 400 });
      }
      const businessName = optionalText(body, "businessName", 160);
      const businessNature = optionalText(body, "businessNature", 160);
      const addressLine1 = optionalText(body, "addressLine1", PARTY_ADDRESS_LIMITS.addressLine1);
      const addressLine2 = optionalText(body, "addressLine2", PARTY_ADDRESS_LIMITS.addressLine2);
      const district = optionalText(body, "district", PARTY_ADDRESS_LIMITS.district);
      const state = optionalText(body, "state", PARTY_ADDRESS_LIMITS.state);
      const city = optionalText(body, "city", PARTY_ADDRESS_LIMITS.city);
      const postalCode = optionalText(body, "postalCode", PARTY_ADDRESS_LIMITS.postalCode);
      const legacyFullAddress = optionalText(body, "fullAddress", 2000);
      const fullAddress = formatPartyAddress({ addressLine1, addressLine2, district, state, city, postalCode }) || legacyFullAddress;
      const rawAadhaarNumber = optionalText(body, "aadhaarNumber", 20);
      const aadhaarNumber = rawAadhaarNumber === null || rawAadhaarNumber === undefined
        ? rawAadhaarNumber
        : normalizeTenantAadhaarNumber(rawAadhaarNumber);
      const fatherName = optionalText(body, "fatherName", 120);
      const email = optionalText(body, "email", 254);
      const photo = photoDataUrl(body);
      if (businessName === undefined || businessNature === undefined || addressLine1 === undefined || addressLine2 === undefined ||
        district === undefined || state === undefined || city === undefined || postalCode === undefined ||
        legacyFullAddress === undefined || aadhaarNumber === undefined ||
        (aadhaarNumber && !/^\d{12}$/.test(aadhaarNumber)) ||
        fatherName === undefined || email === undefined || photo === undefined ||
        (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        return NextResponse.json({ error: "Check the optional tenant KYC details and photo." }, { status: 400 });
      }
      Object.assign(input, {
        fullName, mobileNumber: mobileNumber || null, businessName, businessNature, fullAddress, aadhaarNumber, fatherName, email, photoDataUrl: photo,
        addressLine1, addressLine2, district, state, city, postalCode,
      });
    }

    if (!shouldUseDatabase()) {
      try {
        const item = await updateDevPortfolioItem(session.mobileNumber, kind, id, input);
        return NextResponse.json({ item });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to update portfolio item.";
        console.error("Unable to update local owner portfolio item.", error);
        return NextResponse.json({ error: message }, { status: error instanceof TenantAadhaarError ? 409 : 400 });
      }
    }

    try {
      const owner = await prisma.propertyOwner.findUnique({
        where: { mobileNumber: session.mobileNumber },
        select: { id: true, fullName: true },
      });
      if (!owner) return NextResponse.json({ error: "Owner account was not found." }, { status: 404 });

      if (kind === "company") {
        const company = await prisma.company.updateMany({
          where: { id, ownerId: owner.id },
          data: { name: input.name! },
        });
        if (!company.count) return NextResponse.json({ error: "Company not found in your account." }, { status: 404 });
      } else if (kind === "building") {
        const company = await prisma.company.findFirst({
          where: { id: input.companyId!, ownerId: owner.id },
          select: { id: true },
        });
        if (!company) return NextResponse.json({ error: "Company not found in your account." }, { status: 404 });
        const building = await prisma.building.updateMany({
          where: { id, ownerId: owner.id },
          data: {
            companyId: input.companyId,
            name: input.name!,
            address: input.address!,
            city: input.city!,
            state: input.state!,
            postalCode: input.postalCode!,
            panchayat: input.panchayat,
            ownerName: owner.fullName,
            ownerMobile: session.mobileNumber,
          },
        });
        if (!building.count) return NextResponse.json({ error: "Property not found in your account." }, { status: 404 });
      } else {
        const data = {
            fullName: input.fullName!,
            mobileNumber: input.mobileNumber,
            businessName: input.businessName,
            businessNature: input.businessNature,
            fullAddress: input.fullAddress,
            addressLine1: input.addressLine1,
            addressLine2: input.addressLine2,
            district: input.district,
            state: input.state,
            city: input.city,
            postalCode: input.postalCode,
            aadhaarNumber: input.aadhaarNumber,
            fatherName: input.fatherName,
            email: input.email,
            photoDataUrl: input.photoDataUrl,
        };
        const tenant = await prisma.$transaction(async (transaction) => {
          const current = await transaction.tenant.findFirst({
            where: { id, ownerId: owner.id },
            select: { id: true, aadhaarNumber: true },
          });
          if (!current) return null;
          if (input.mobileNumber) {
            const duplicate = await transaction.tenant.findFirst({
              where: { id: { not: id }, mobileNumber: input.mobileNumber },
              select: { id: true },
            });
            if (duplicate) throw new PortfolioConflictError("This mobile number is already registered.");
          }
          const aadhaarNumber = await resolveTenantAadhaarNumber(
            transaction,
            typeof input.aadhaarNumber === "string" ? input.aadhaarNumber : null,
            current.aadhaarNumber,
            current.id,
          );
          return transaction.tenant.update({
            where: { id: current.id },
            data: { ...data, aadhaarNumber },
          });
        }, { isolationLevel: "Serializable" });
        if (!tenant) return NextResponse.json({ error: "Tenant not found in your account." }, { status: 404 });
      }
      return NextResponse.json({ success: true });
    } catch (error) {
      if (error instanceof TenantAadhaarError || error instanceof PortfolioConflictError) {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      if (error && typeof error === "object" && "code" in error && error.code === "P2034") {
        return NextResponse.json(
          { error: "Tenant details changed while saving. Refresh the page and try again." },
          { status: 409 },
        );
      }
      console.error(`Unable to update database owner ${kind}.`, error);
      return NextResponse.json({ error: `Unable to update ${kind}. Check the database connection.` }, { status: 503 });
    }
  }

  if (kind !== "asset") {
    return NextResponse.json({ error: "Unknown portfolio update type." }, { status: 400 });
  }

  const assetId = text(body, "id", 100);
  const buildingId = text(body, "buildingId", 100);
  const name = text(body, "name", 120);
  const assetType = text(body, "assetType", 60);
  const unitNumber = text(body, "unitNumber", 40);
  const monthlyRent = positiveAmount(body, "monthlyRent", true);
  const securityDeposit = positiveAmount(body, "securityDeposit", true);
  const externalBuildingId = text(body, "externalBuildingId", 40);
  const ward = optionalText(body, "ward", 20);
  const roomNumber = optionalText(body, "roomNumber", 40);
  const ksmartBuildingId = optionalText(body, "ksmartBuildingId", 60);
  const ksrbId = optionalText(body, "ksrbId", 60);
  const settings = agreementSettings(body);
  if (
    !assetId ||
    !buildingId ||
    !name ||
    !assetType ||
    !unitNumber ||
    monthlyRent === null ||
    securityDeposit === null ||
    ward === undefined ||
    roomNumber === undefined ||
    ksmartBuildingId === undefined ||
    ksrbId === undefined ||
    !settings
  ) {
    return NextResponse.json({ error: "Complete all asset fields using valid rent, deposit, and duration." }, { status: 400 });
  }

  const input = {
    buildingId,
    name,
    assetType,
    unitNumber,
    monthlyRent,
    securityDeposit,
    externalBuildingId,
    ward,
    roomNumber,
    ksmartBuildingId,
    ksrbId,
    agreementDurationUnit: settings.unit,
    agreementDurationValue: settings.value,
    agreementStartDate: settings.startDate,
  };

  if (!shouldUseDatabase()) {
    try {
      const asset = await updateDevAsset(session.mobileNumber, assetId, input);
      return NextResponse.json({ asset });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to update asset.";
      console.error("Unable to update local owner asset.", error);
      return NextResponse.json({ error: message }, { status: 400 });
    }
  }

  try {
    const owner = await prisma.propertyOwner.findUnique({
      where: { mobileNumber: session.mobileNumber },
      select: { id: true },
    });
    if (!owner) return NextResponse.json({ error: "Owner account was not found." }, { status: 404 });

    const [asset, building, duplicateUnit] = await Promise.all([
      prisma.asset.findFirst({
        where: { id: assetId, building: { ownerId: owner.id } },
        select: {
          id: true, buildingId: true, name: true, assetType: true, unitNumber: true,
          monthlyRent: true, securityDeposit: true, agreementDurationUnit: true,
          agreementDurationValue: true, agreementStartDate: true, externalBuildingId: true,
          ward: true, roomNumber: true, ksmartBuildingId: true, ksrbId: true,
        },
      }),
      prisma.building.findFirst({
        where: { id: buildingId, ownerId: owner.id },
        select: { id: true },
      }),
      prisma.asset.findFirst({
        where: { id: { not: assetId }, buildingId, unitNumber },
        select: { id: true },
      }),
    ]);
    if (!asset) return NextResponse.json({ error: "Asset not found in your account." }, { status: 404 });
    if (!building) return NextResponse.json({ error: "Building not found in your account." }, { status: 404 });
    if (duplicateUnit) {
      return NextResponse.json({ error: "This unit number already exists in that building." }, { status: 409 });
    }

    const updatedAsset = await prisma.$transaction(async (transaction) => {
      const current = await transaction.asset.findUnique({
        where: { id: assetId },
        select: {
          buildingId: true, name: true, assetType: true, unitNumber: true,
          monthlyRent: true, securityDeposit: true, agreementDurationUnit: true,
          agreementDurationValue: true, agreementStartDate: true, externalBuildingId: true,
          ward: true, roomNumber: true, ksmartBuildingId: true, ksrbId: true,
        },
      });
      if (!current) throw new PortfolioNotFoundError("Asset not found in your account.");
      const agreementStartDate = input.agreementStartDate
        ? new Date(`${input.agreementStartDate}T00:00:00.000Z`)
        : null;
      const changed =
        current.buildingId !== input.buildingId ||
        current.name !== input.name ||
        current.assetType !== input.assetType ||
        current.unitNumber !== input.unitNumber ||
        current.monthlyRent !== input.monthlyRent ||
        current.securityDeposit !== input.securityDeposit ||
        current.agreementDurationUnit !== input.agreementDurationUnit ||
        current.agreementDurationValue !== input.agreementDurationValue ||
        (current.agreementStartDate?.toISOString().slice(0, 10) ?? null) !== input.agreementStartDate ||
        current.externalBuildingId !== input.externalBuildingId ||
        current.ward !== input.ward ||
        current.roomNumber !== input.roomNumber ||
        current.ksmartBuildingId !== input.ksmartBuildingId ||
        current.ksrbId !== input.ksrbId;
      const updated = await transaction.asset.update({
        where: { id: assetId },
        data: { ...input, agreementStartDate },
      });
      if (changed) {
        await syncAgreementAmountsFromAssets(transaction, [assetId]);
      }
      return updated;
    });
    return NextResponse.json({ asset: updatedAsset });
  } catch (error) {
    console.error("Unable to update database owner asset.", error);
    return NextResponse.json(
      { error: "Unable to update asset. Check the database connection and migrations." },
      { status: 503 },
    );
  }
}

export async function DELETE(request: Request) {
  const session = await getOwnerSession();
  if (!session) {
    return NextResponse.json({ error: "Owner sign-in is required." }, { status: 401 });
  }

  let body: unknown;
  try {
    body = uppercaseBusinessText(await request.json());
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  if (!isRecord(body)) {
    return NextResponse.json({ error: "Invalid portfolio delete request." }, { status: 400 });
  }
  const kind = text(body, "kind", 20);
  if (
    kind !== "company" &&
    kind !== "building" &&
    kind !== "asset" &&
    kind !== "tenant" &&
    kind !== "agreement"
  ) {
    return NextResponse.json({ error: "Choose a valid portfolio item to delete." }, { status: 400 });
  }

  if (Array.isArray(body.ids)) {
    const ids = body.ids.map((value) =>
      typeof value === "string" ? value.trim() : "",
    );
    if (
      ids.length === 0 ||
      ids.some((id) => id.length === 0 || id.length > 100) ||
      new Set(ids).size !== ids.length
    ) {
      return NextResponse.json({ error: "Select one or more valid, unique records to delete." }, { status: 400 });
    }

    if (!shouldUseDatabase()) {
      try {
        const result = await deleteDevPortfolioItems(session.mobileNumber, kind, ids);
        return NextResponse.json(result);
      } catch (error) {
        if (error instanceof DevPortfolioConflictError) {
          return NextResponse.json({ error: error.message }, { status: 409 });
        }
        console.error(`Unable to bulk-delete local owner ${kind}.`, error);
        return NextResponse.json(
          { error: error instanceof Error ? error.message : `Unable to delete selected ${kind} records.` },
          { status: 400 },
        );
      }
    }

    try {
      const owner = await prisma.propertyOwner.findUnique({
        where: { mobileNumber: session.mobileNumber },
        select: { id: true },
      });
      if (!owner) return NextResponse.json({ error: "Owner account was not found." }, { status: 404 });

      await prisma.$transaction(async (transaction) => {
        if (kind === "company") {
          const records = await transaction.company.findMany({
            where: { id: { in: ids }, ownerId: owner.id },
            select: { id: true, _count: { select: { buildings: true } } },
          });
          if (records.length !== ids.length) throw new PortfolioNotFoundError("One or more companies were not found in your account.");
          if (records.some((record) => record._count.buildings > 0)) {
            throw new PortfolioConflictError("Selected companies contain properties. Delete those properties first.");
          }
          await transaction.company.deleteMany({ where: { id: { in: ids }, ownerId: owner.id } });
        } else if (kind === "building") {
          const records = await transaction.building.findMany({
            where: { id: { in: ids }, ownerId: owner.id },
            select: { id: true, _count: { select: { assets: true } } },
          });
          if (records.length !== ids.length) throw new PortfolioNotFoundError("One or more properties were not found in your account.");
          if (records.some((record) => record._count.assets > 0)) {
            throw new PortfolioConflictError("Selected properties contain units. Delete those units first.");
          }
          await transaction.building.deleteMany({ where: { id: { in: ids }, ownerId: owner.id } });
        } else if (kind === "asset") {
          const records = await transaction.asset.findMany({
            where: { id: { in: ids }, building: { ownerId: owner.id } },
            select: { id: true, _count: { select: { agreements: true, tenants: true } } },
          });
          if (records.length !== ids.length) throw new PortfolioNotFoundError("One or more units were not found in your account.");
          if (records.some((record) => record._count.agreements > 0)) {
            throw new PortfolioConflictError(
              "Selected units include agreements. Archive all associated agreements first; their history remains available in Deleted agreements.",
            );
          }
          if (records.some((record) => record._count.tenants > 0)) {
            throw new PortfolioConflictError("Selected units have assigned tenants. Delete or reassign those tenants first.");
          }
          await transaction.asset.deleteMany({ where: { id: { in: ids }, building: { ownerId: owner.id } } });
        } else if (kind === "tenant") {
          const records = await transaction.tenant.findMany({
            where: { id: { in: ids }, ownerId: owner.id },
            select: { id: true },
          });
          if (records.length !== ids.length) throw new PortfolioNotFoundError("One or more tenants were not found in your account.");
          await transaction.rentalAgreement.updateMany({
            where: { tenantId: { in: ids } },
            data: { status: "EXPIRED" },
          });
          await transaction.tenant.deleteMany({ where: { id: { in: ids }, ownerId: owner.id } });
        } else {
          const records = await transaction.rentalAgreement.findMany({
            where: { id: { in: ids }, asset: { building: { ownerId: owner.id } } },
            include: {
              tenant: { select: { fullName: true, mobileNumber: true } },
              mergedMembers: { select: { id: true } },
              asset: {
                include: {
                  building: { select: { name: true, address: true, city: true, state: true } },
                  termTemplates: {
                    orderBy: { template: { name: "asc" } },
                    include: {
                      template: {
                        include: { items: { orderBy: { position: "asc" } } },
                      },
                    },
                  },
                },
              },
            },
          });
          if (records.length !== ids.length) throw new PortfolioNotFoundError("One or more agreements were not found in your account.");
          if (records.some((record) => record.mergedMembers.length > 0 || record.mergedIntoAgreementId)) {
            throw new PortfolioConflictError("Split merged agreements before archiving them.");
          }
          for (const record of records) {
            const tenant = record.tenant;
            const tenantId = record.tenantId;
            if (!tenant || !tenantId) {
              throw new PortfolioConflictError("This agreement no longer has tenant details to archive.");
            }
            await transaction.archivedRentalAgreement.create({
              data: buildArchivedAgreementData(owner.id, { ...record, tenant }),
            });
            await transaction.agreementRenewalDismissal.upsert({
              where: {
                assetId_tenantId_agreementYear: {
                  assetId: record.assetId,
                  tenantId,
                  agreementYear: record.agreementYear,
                },
              },
              update: {},
              create: {
                assetId: record.assetId,
                tenantId,
                agreementYear: record.agreementYear,
              },
            });
          }
          await transaction.rentalAgreement.deleteMany({ where: { id: { in: ids } } });
        }
      }, { isolationLevel: "Serializable" });
      return NextResponse.json({ success: true, deletedCount: ids.length });
    } catch (error) {
      if (error instanceof PortfolioConflictError) {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      if (error instanceof PortfolioNotFoundError) {
        return NextResponse.json({ error: error.message }, { status: 404 });
      }
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        (error.code === "P2003" || error.code === "P2034")
      ) {
        return NextResponse.json(
          { error: "Selected records changed or still have linked records. Refresh the list and try again." },
          { status: 409 },
        );
      }
      console.error(`Unable to bulk-delete database owner ${kind}.`, error);
      return NextResponse.json(
        { error: `Unable to delete selected ${kind} records. Check the database connection.` },
        { status: 503 },
      );
    }
  }

  const id = text(body, "id", 100);
  if (!id) {
    return NextResponse.json({ error: "Choose a valid portfolio item to delete." }, { status: 400 });
  }

  if (!shouldUseDatabase()) {
    try {
      await deleteDevPortfolioItem(session.mobileNumber, kind, id);
      return NextResponse.json({ success: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to delete portfolio item.";
      if (error instanceof DevPortfolioConflictError) {
        return NextResponse.json({ error: message }, { status: 409 });
      }
      console.error("Unable to delete local owner portfolio item.", error);
      return NextResponse.json({ error: message }, { status: 400 });
    }
  }

  try {
    const owner = await prisma.propertyOwner.findUnique({
      where: { mobileNumber: session.mobileNumber },
      select: { id: true },
    });
    if (!owner) return NextResponse.json({ error: "Owner account was not found." }, { status: 404 });

    if (kind === "company") {
      const company = await prisma.company.findFirst({
        where: { id, ownerId: owner.id },
        select: { id: true, _count: { select: { buildings: true } } },
      });
      if (!company) return NextResponse.json({ error: "Company not found in your account." }, { status: 404 });
      if (company._count.buildings) {
        return NextResponse.json({
          error: `This company has ${company._count.buildings} ${company._count.buildings === 1 ? "property" : "properties"}. Move or delete them before deleting the company.`,
        }, { status: 409 });
      }
      await prisma.company.delete({ where: { id: company.id } });
    } else if (kind === "building") {
      const building = await prisma.building.findFirst({
        where: { id, ownerId: owner.id },
        select: { id: true, _count: { select: { assets: true } } },
      });
      if (!building) return NextResponse.json({ error: "Property not found in your account." }, { status: 404 });
      if (building._count.assets) {
        return NextResponse.json({
          error: `This property has ${building._count.assets} ${building._count.assets === 1 ? "unit" : "units"}. Delete its units before deleting the property.`,
        }, { status: 409 });
      }
      await prisma.building.delete({ where: { id: building.id } });
    } else if (kind === "asset") {
      const asset = await prisma.asset.findFirst({
        where: { id, building: { ownerId: owner.id } },
        select: { id: true, _count: { select: { agreements: true, tenants: true } } },
      });
      if (!asset) return NextResponse.json({ error: "Unit not found in your account." }, { status: 404 });
      if (asset._count.agreements) {
        return NextResponse.json({
          error: `This unit has ${asset._count.agreements} agreement ${asset._count.agreements === 1 ? "record" : "records"}. Archive all associated agreements first; their history remains available in Deleted agreements.`,
        }, { status: 409 });
      }
      if (asset._count.tenants) {
        return NextResponse.json({
          error: `This unit has ${asset._count.tenants} assigned ${asset._count.tenants === 1 ? "tenant" : "tenants"}. Delete the assigned tenant records first, then delete the unit.`,
        }, { status: 409 });
      }
      await prisma.asset.delete({ where: { id: asset.id } });
    } else if (kind === "tenant") {
      const tenant = await prisma.tenant.findFirst({
        where: { id, ownerId: owner.id },
        select: { id: true },
      });
      if (!tenant) return NextResponse.json({ error: "Tenant not found in your account." }, { status: 404 });
      await prisma.$transaction(async (transaction) => {
        await transaction.rentalAgreement.updateMany({
          where: { tenantId: tenant.id },
          data: { status: "EXPIRED" },
        });
        await transaction.tenant.delete({ where: { id: tenant.id } });
      }, { isolationLevel: "Serializable" });
    } else {
      const agreement = await prisma.rentalAgreement.findFirst({
        where: { id, asset: { building: { ownerId: owner.id } } },
        include: {
          tenant: { select: { fullName: true, mobileNumber: true } },
          mergedMembers: { select: { id: true } },
          asset: {
            include: {
              building: { select: { name: true, address: true, city: true, state: true } },
              termTemplates: {
                orderBy: { template: { name: "asc" } },
                include: {
                  template: {
                    include: { items: { orderBy: { position: "asc" } } },
                  },
                },
              },
            },
          },
        },
      });
      if (!agreement) return NextResponse.json({ error: "Agreement not found in your account." }, { status: 404 });
      if (agreement.mergedMembers.length > 0 || agreement.mergedIntoAgreementId) {
        return NextResponse.json({ error: "Split this merged agreement before archiving it." }, { status: 409 });
      }
      const tenant = agreement.tenant;
      const tenantId = agreement.tenantId;
      if (!tenant || !tenantId) {
        return NextResponse.json({ error: "This agreement no longer has tenant details to archive." }, { status: 409 });
      }
      await prisma.$transaction(async (transaction) => {
        await transaction.archivedRentalAgreement.create({
          data: buildArchivedAgreementData(owner.id, { ...agreement, tenant }),
        });
        await transaction.agreementRenewalDismissal.upsert({
          where: {
            assetId_tenantId_agreementYear: {
              assetId: agreement.assetId,
              tenantId,
              agreementYear: agreement.agreementYear,
            },
          },
          update: {},
          create: {
            assetId: agreement.assetId,
            tenantId,
            agreementYear: agreement.agreementYear,
          },
        });
        await transaction.rentalAgreement.delete({ where: { id: agreement.id } });
      });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`Unable to delete database owner ${kind}.`, error);
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "P2021"
    ) {
      return NextResponse.json(
        { error: "The database is missing a required migration. Run `npm run db:migrate:deploy`, then retry deletion." },
        { status: 503 },
      );
    }
    return NextResponse.json({ error: `Unable to delete ${kind}. Check the database connection.` }, { status: 503 });
  }
}
