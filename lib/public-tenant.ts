import { createHash } from "node:crypto";
import { prisma } from "@/lib/database";
import { formatPartyAddress } from "@/lib/party-address";
import { getMissingPublicTenantProfileFields } from "@/lib/public-tenant-profile-fields";

export async function getPublicTenantData(token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const tenant = await prisma.tenant.findUnique({
    where: { publicShareTokenHash: tokenHash },
    select: {
      ownerId: true,
      fullName: true,
      mobileNumber: true,
      businessName: true,
      businessNature: true,
      fullAddress: true,
      addressLine1: true,
      addressLine2: true,
      district: true,
      state: true,
      city: true,
      postalCode: true,
      aadhaarNumber: true,
      fatherName: true,
      email: true,
      photoDataUrl: true,
      assets: {
        orderBy: { createdAt: "desc" },
        select: {
          asset: {
            select: {
              id: true,
              name: true,
              assetType: true,
              unitNumber: true,
              roomNumber: true,
              ward: true,
              ksmartBuildingId: true,
              ksrbId: true,
              monthlyRent: true,
              securityDeposit: true,
              building: { select: { name: true, city: true, state: true } },
            },
          },
        },
      },
      agreements: {
        where: {
          mergedIntoAgreementId: null,
          OR: [
            { status: "EXPIRED" },
            { status: "ACTIVE", endDate: { gte: today } },
          ],
        },
        orderBy: { startDate: "desc" },
        select: {
          id: true,
          agreementNumber: true,
          startDate: true,
          endDate: true,
          monthlyRent: true,
          securityDeposit: true,
          terms: true,
          importantTerms: true,
          status: true,
          mergedMembers: {
            select: {
              asset: {
                select: { id: true, name: true, unitNumber: true, roomNumber: true },
              },
            },
          },
          asset: {
            select: {
              id: true,
              name: true,
              assetType: true,
              unitNumber: true,
              roomNumber: true,
              ward: true,
              ksmartBuildingId: true,
              ksrbId: true,
              monthlyRent: true,
              securityDeposit: true,
              building: { select: { name: true, city: true, state: true } },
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
      },
    },
  });

  if (!tenant) return null;
  const missingProfileFields = getMissingPublicTenantProfileFields(tenant);
  const requiresAssetAssignment = tenant.assets.length === 0;
  const propertyOwnerId = tenant.ownerId;
  const canAssignAsset = propertyOwnerId !== null && tenant.assets.length === 0;
  const profileComplete = missingProfileFields.length === 0 && !requiresAssetAssignment;
  const assignedAssets = !profileComplete
    ? tenant.assets.map(({ asset }) => ({
        id: asset.id,
        name: asset.name,
        unitNumber: asset.unitNumber,
        buildingName: asset.building.name,
      }))
    : [];
  const vacantAssets = canAssignAsset && propertyOwnerId !== null
    ? await prisma.asset.findMany({
        where: {
          building: {
            OR: [
              { ownerId: propertyOwnerId },
              { company: { ownerId: propertyOwnerId } },
            ],
          },
          tenants: { none: {} },
          agreements: {
            none: {
              status: "ACTIVE",
              endDate: { gte: today },
            },
          },
        },
        orderBy: [{ name: "asc" }, { unitNumber: "asc" }],
        select: {
          id: true,
          name: true,
          unitNumber: true,
          monthlyRent: true,
          securityDeposit: true,
          building: { select: { name: true } },
        },
      })
    : [];
  return {
    profileComplete,
    missingProfileFields,
    requiresAssetAssignment,
    canAssignAsset,
    assignedAssets,
    vacantAssets: vacantAssets.map(({ building, ...asset }) => ({
      ...asset,
      buildingName: building.name,
    })),
    tenant: {
      fullName: tenant.fullName,
      mobileNumber: tenant.mobileNumber,
      businessName: tenant.businessName,
      businessNature: tenant.businessNature,
      fullAddress: tenant.fullAddress,
      addressLine1: tenant.addressLine1,
      addressLine2: tenant.addressLine2,
      district: tenant.district,
      state: tenant.state,
      city: tenant.city,
      postalCode: tenant.postalCode,
      formattedAddress: formatPartyAddress(tenant) || tenant.fullAddress,
      aadhaarNumber: tenant.aadhaarNumber,
      fatherName: tenant.fatherName,
      email: tenant.email,
      photoDataUrl: tenant.photoDataUrl,
    },
    assets: profileComplete ? tenant.assets.map(({ asset }) => ({
      id: asset.id,
      name: asset.name,
      assetType: asset.assetType,
      unitNumber: asset.unitNumber,
      roomNumber: asset.roomNumber,
      ward: asset.ward,
      ksmartBuildingId: asset.ksmartBuildingId,
      ksrbId: asset.ksrbId,
      monthlyRent: asset.monthlyRent,
      securityDeposit: asset.securityDeposit,
      buildingName: asset.building.name,
      city: asset.building.city,
      state: asset.building.state,
    })) : [],
    agreements: profileComplete ? tenant.agreements.map(({ asset, mergedMembers, ...agreement }) => ({
      ...agreement,
      mergedAssetIds: [...new Set(mergedMembers.map(({ asset: mergedAsset }) => mergedAsset.id))],
      startDate: agreement.startDate.toISOString().slice(0, 10),
      endDate: agreement.endDate.toISOString().slice(0, 10),
      propertyName: [...new Map([asset, ...mergedMembers.map(({ asset: mergedAsset }) => mergedAsset)]
        .map((entry) => [entry.id, entry])).values()]
        .map((entry) => `${entry.name} · Unit ${entry.roomNumber ?? entry.unitNumber}`)
        .join(", "),
      buildingName: asset.building.name,
      buildingAddress: [asset.building.city, asset.building.state].filter(Boolean).join(", "),
      assetId: asset.id,
      tenantId: "",
      templateTerms: asset.termTemplates.map(({ template }) => ({
        templateId: template.id,
        heading: template.name,
        items: template.items.map(({ id, position, text, importantObligation }) => ({
          id,
          position,
          text,
          importantObligation,
        })),
      })),
    })) : [],
  };
}
