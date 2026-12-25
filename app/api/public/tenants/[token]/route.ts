import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/database";
import { formatPartyAddress } from "@/lib/party-address";
import { getPublicTenantData } from "@/lib/public-tenant";
import {
  getMissingPublicTenantProfileFields as getMissingFields,
  publicTenantProfileFields,
  publicTenantProfileFieldNames,
  type PublicTenantProfileField,
} from "@/lib/public-tenant-profile-fields";
import { shouldUseDatabase } from "@/lib/storage-mode";

export const dynamic = "force-dynamic";

class PublicTenantAssignmentConflictError extends Error {}

export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  if (!shouldUseDatabase()) {
    return NextResponse.json(
      { error: "Public tenant pages are unavailable in local demo storage." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  try {
    const { token } = await params;
    const data = await getPublicTenantData(token);
    if (!data) {
      return NextResponse.json({ error: "This shared tenant page is unavailable." }, { status: 404 });
    }
    return NextResponse.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Unable to load a public tenant page.", error);
    return NextResponse.json(
      { error: "This tenant page is temporarily unavailable." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ token: string }> }) {
  if (!shouldUseDatabase()) {
    return NextResponse.json(
      { error: "Public tenant profile updates are unavailable in local demo storage." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  try {
    const { token } = await params;
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      return NextResponse.json({ error: "This shared tenant page is unavailable." }, { status: 404 });
    }

    const tokenHash = createHash("sha256").update(token).digest("hex");
    const tenant = await prisma.tenant.findUnique({
      where: { publicShareTokenHash: tokenHash },
      select: {
        id: true,
        ownerId: true,
        fullName: true,
        mobileNumber: true,
        email: true,
        businessName: true,
        businessNature: true,
        addressLine1: true,
        addressLine2: true,
        district: true,
        state: true,
        city: true,
        postalCode: true,
        aadhaarNumber: true,
        fatherName: true,
        assets: { select: { assetId: true } },
      },
    });
    if (!tenant) {
      return NextResponse.json({ error: "This shared tenant page is unavailable." }, { status: 404 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Submit valid tenant profile fields." }, { status: 400 });
    }
    const submitted = body as Record<string, unknown>;
    const rawAssetId = submitted.assetId;
    if (rawAssetId !== undefined && typeof rawAssetId !== "string") {
      return NextResponse.json({ error: "Select a valid vacant asset." }, { status: 400 });
    }
    const assetId = typeof rawAssetId === "string" ? rawAssetId.trim() : "";
    if (assetId.length > 100) {
      return NextResponse.json({ error: "Select a valid vacant asset." }, { status: 400 });
    }
    const submittedProfile = Object.fromEntries(
      Object.entries(submitted).filter(([field]) => field !== "assetId"),
    );
    const allowedFields = new Set<PublicTenantProfileField>(publicTenantProfileFieldNames);
    const updates: Partial<Record<Exclude<PublicTenantProfileField, "email">, string>> = {};
    let emailUpdate: string | null | undefined;

    for (const [field, rawValue] of Object.entries(submittedProfile)) {
      if (!Object.hasOwn(publicTenantProfileFields, field) || !allowedFields.has(field as PublicTenantProfileField)) {
        return NextResponse.json(
          { error: "Only tenant profile fields can be updated from this link." },
          { status: 400 },
        );
      }
      if (typeof rawValue !== "string") {
        return NextResponse.json({ error: `${publicTenantProfileFields[field as PublicTenantProfileField].label} must be text.` }, { status: 400 });
      }

      const fieldName = field as PublicTenantProfileField;
      const value = rawValue.trim();
      const fieldRule = publicTenantProfileFields[fieldName];
      const optionalField = fieldName === "addressLine2" || fieldName === "email";
      if ((!value && !optionalField) || value.length > fieldRule.maxLength) {
        return NextResponse.json(
          { error: `Enter ${fieldRule.label.toLowerCase()} (maximum ${fieldRule.maxLength} characters).` },
          { status: 400 },
        );
      }
      const normalized = fieldName === "mobileNumber" || fieldName === "aadhaarNumber"
        ? value.replace(/\D/g, "")
        : value;
      if (fieldName === "mobileNumber" && !/^\d{10,15}$/.test(normalized)) {
        return NextResponse.json({ error: "Enter a valid mobile number with 10 to 15 digits." }, { status: 400 });
      }
      if (fieldName === "aadhaarNumber" && !/^\d{12}$/.test(normalized)) {
        return NextResponse.json({ error: "Aadhaar number must contain exactly 12 digits." }, { status: 400 });
      }
      if (fieldName === "email" && normalized && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
        return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
      }
      if (fieldName === "email") {
        const storedEmail = normalized || null;
        if ((tenant.email ?? null) !== storedEmail) emailUpdate = storedEmail;
      } else if ((tenant[fieldName] ?? "") !== normalized) {
        updates[fieldName] = normalized;
      }
    }

    if (assetId && (
      getMissingFields(tenant).length === 0 ||
      tenant.ownerId === null ||
      tenant.assets.length > 0
    )) {
      return NextResponse.json(
        { error: "An asset cannot be selected for this tenant profile. Contact the property owner for an assignment." },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }

    const updatedTenant = { ...tenant, ...updates, ...(emailUpdate !== undefined ? { email: emailUpdate } : {}) };
    const remainingFields = getMissingFields(updatedTenant);
    if (remainingFields.length) {
      return NextResponse.json(
        { error: `Complete these fields: ${remainingFields.map((field) => publicTenantProfileFields[field].label).join(", ")}.` },
        { status: 400 },
      );
    }

    const address = {
      addressLine1: updatedTenant.addressLine1,
      addressLine2: updatedTenant.addressLine2,
      district: updatedTenant.district,
      state: updatedTenant.state,
      city: updatedTenant.city,
      postalCode: updatedTenant.postalCode,
    };

    if (assetId) {
      await prisma.$transaction(async (transaction) => {
        const currentTenant = await transaction.tenant.findUnique({
          where: { id: tenant.id },
          select: { ownerId: true, assets: { select: { assetId: true } } },
        });
        if (
          !currentTenant ||
          currentTenant.ownerId !== tenant.ownerId ||
          currentTenant.assets.length > 0
        ) {
          throw new PublicTenantAssignmentConflictError(
            "An asset is already assigned to this tenant. Contact the property owner if it needs to be changed.",
          );
        }
        const today = new Date();
        today.setUTCHours(0, 0, 0, 0);
        const vacantAsset = await transaction.asset.findFirst({
          where: {
            id: assetId,
            building: { ownerId: tenant.ownerId },
            tenants: { none: {} },
            agreements: {
              none: {
                status: "ACTIVE",
                endDate: { gte: today },
              },
            },
          },
          select: { id: true },
        });
        if (!vacantAsset) {
          throw new PublicTenantAssignmentConflictError(
            "That asset is no longer vacant. Refresh the page and choose another asset.",
          );
        }
        await transaction.assetTenant.create({
          data: { assetId: vacantAsset.id, tenantId: tenant.id },
        }).catch((error: unknown) => {
          if (
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "P2002"
          ) {
            throw new PublicTenantAssignmentConflictError(
              "That asset was just assigned to another tenant. Refresh the page and choose another asset.",
            );
          }
          throw error;
        });
        if (Object.keys(updates).length || emailUpdate !== undefined) {
          await transaction.tenant.update({
            where: { id: tenant.id },
            data: {
              ...updates,
              ...(emailUpdate !== undefined ? { email: emailUpdate } : {}),
              fullAddress: formatPartyAddress(address),
            },
          });
        }
      }, { isolationLevel: "Serializable" });
    } else if (Object.keys(updates).length || emailUpdate !== undefined) {
      await prisma.tenant.update({
        where: { id: tenant.id },
        data: {
          ...updates,
          ...(emailUpdate !== undefined ? { email: emailUpdate } : {}),
          fullAddress: formatPartyAddress(address),
        },
      });
    }

    const data = await getPublicTenantData(token);
    if (!data) {
      return NextResponse.json({ error: "This shared tenant page is unavailable." }, { status: 404 });
    }
    return NextResponse.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof PublicTenantAssignmentConflictError) {
      return NextResponse.json(
        { error: error.message },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "P2034"
    ) {
      return NextResponse.json(
        { error: "The profile or asset changed while saving. Refresh the page and try again." },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      return NextResponse.json(
        { error: "That mobile number is already used by another tenant. Contact the property owner to update it." },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }
    console.error("Unable to update a public tenant profile.", error);
    return NextResponse.json(
      { error: "Unable to update this tenant profile right now." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
