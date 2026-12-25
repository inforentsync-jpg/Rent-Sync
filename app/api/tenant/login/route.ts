import { NextResponse } from "next/server";
import { getDevTenantMobile } from "@/lib/dev-store";
import { prisma } from "@/lib/database";
import { verifyPassword } from "@/lib/password";
import { createSessionToken, SESSION_COOKIE } from "@/lib/session";
import { shouldUseDatabase } from "@/lib/storage-mode";
import { verifyTenantOwnerContextToken } from "@/lib/tenant-owner-context";

type LoginBody = {
  mobileNumber?: string;
  aadhaarNumber?: string;
  method?: "otp" | "password";
  otp?: string;
  password?: string;
  ownerContextToken?: string;
};

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  if (
    !body ||
    typeof body !== "object" ||
    ("method" in body && body.method !== undefined && body.method !== "otp" && body.method !== "password") ||
    ("mobileNumber" in body && body.mobileNumber !== undefined && typeof body.mobileNumber !== "string") ||
    ("aadhaarNumber" in body && body.aadhaarNumber !== undefined && typeof body.aadhaarNumber !== "string") ||
    (!("aadhaarNumber" in body) && (!("mobileNumber" in body) || !("method" in body))) ||
    ("otp" in body && body.otp !== undefined && typeof body.otp !== "string") ||
    ("password" in body && body.password !== undefined && typeof body.password !== "string") ||
    ("ownerContextToken" in body && body.ownerContextToken !== undefined && typeof body.ownerContextToken !== "string")
  ) {
    return NextResponse.json(
      { error: "Aadhaar or mobile number is required." },
      { status: 400 },
    );
  }
  const loginBody = body as LoginBody;
  let ownerContextOwnerId: string | null = null;
  if (loginBody.ownerContextToken !== undefined) {
    ownerContextOwnerId = verifyTenantOwnerContextToken(loginBody.ownerContextToken);
    if (!ownerContextOwnerId) {
      return NextResponse.json(
        { error: "This tenant access link is invalid or has expired. Ask the owner for a new link." },
        { status: 400 },
      );
    }
    if (!shouldUseDatabase()) {
      return NextResponse.json(
        { error: "Tenant access links require database storage." },
        { status: 503 },
      );
    }
    try {
      const owner = await prisma.propertyOwner.findUnique({
        where: { id: ownerContextOwnerId },
        select: { id: true },
      });
      if (!owner) {
        return NextResponse.json({ error: "The owner account for this link no longer exists." }, { status: 400 });
      }
    } catch (error) {
      console.error("Unable to validate tenant owner context.", error);
      return NextResponse.json({ error: "Unable to verify this tenant access link." }, { status: 503 });
    }
  }
  let mobileNumber: string;
  let tenantId: string | undefined;
  let tenant: {
    id: string;
    mobileNumber?: string | null;
    passwordHash?: string | null;
    ownerId?: string | null;
  } | null;

  if (loginBody.aadhaarNumber !== undefined) {
    const aadhaarNumber = loginBody.aadhaarNumber.replace(/\D/g, "");
    if (!/^\d{12}$/.test(aadhaarNumber)) {
      return NextResponse.json({ error: "Enter a valid 12-digit Aadhaar number." }, { status: 400 });
    }
    try {
      const matches = await prisma.tenant.findMany({
        where: { aadhaarNumber },
        select: { id: true, mobileNumber: true, ownerId: true },
        take: 2,
      });
      if (!matches.length) {
        return NextResponse.json(
          { error: "No tenant account was found for this Aadhaar number. Enter your name and mobile number to continue." },
          { status: 404 },
        );
      }
      if (matches.length > 1) {
        return NextResponse.json(
          { error: "This Aadhaar number is linked to multiple tenant records. Contact the property owner to resolve them." },
          { status: 409 },
        );
      }
      tenant = matches[0];
      tenantId = tenant.id;
      mobileNumber = tenant.mobileNumber ?? "";
    } catch (error) {
      console.error("Unable to verify tenant Aadhaar sign-in.", error);
      return NextResponse.json({ error: "Unable to verify tenant account." }, { status: 503 });
    }
  } else {
    mobileNumber = loginBody.mobileNumber!.replace(/\D/g, "");
    if (!/^\d{10,15}$/.test(mobileNumber)) {
      return NextResponse.json({ error: "Enter a valid mobile number." }, { status: 400 });
    }
  if (loginBody.method === "password") {
    if (!loginBody.password || loginBody.password.length > 128) {
      return NextResponse.json({ error: "Enter your password." }, { status: 400 });
    }
  } else {
    if (shouldUseDatabase()) {
      return NextResponse.json(
        { error: "OTP sign-in is unavailable until a real OTP provider is configured." },
        { status: 503 },
      );
    }
    if (loginBody.otp !== "1234") {
      return NextResponse.json({ error: "Incorrect development OTP. Use 1234." }, { status: 401 });
    }
  }

    try {
      tenant = !shouldUseDatabase()
        ? await getDevTenantMobile(mobileNumber)
        : await prisma.tenant.findUnique({
            where: { mobileNumber },
            select: { id: true, passwordHash: true, ownerId: true },
          });
      if (!tenant) {
        return NextResponse.json(
          { error: "This mobile is not registered as a tenant. Ask the property owner to add you." },
          { status: 404 },
        );
      }
      if (
        loginBody.method === "password" &&
        !(await verifyPassword(
          loginBody.password!,
          "passwordHash" in tenant ? tenant.passwordHash ?? null : null,
        ))
      ) {
        return NextResponse.json({ error: "Incorrect mobile number or password." }, { status: 401 });
      }
      tenantId = tenant.id;
    } catch (error) {
      console.error("Unable to find tenant for mobile login.", error);
      return NextResponse.json({ error: "Unable to verify tenant account." }, { status: 503 });
    }
  }

  if (ownerContextOwnerId && tenantId) {
    try {
      const linkedToOwner = await prisma.$transaction(async (transaction) => {
        const currentTenant = await transaction.tenant.findUnique({
          where: { id: tenantId },
          select: { ownerId: true },
        });
        if (!currentTenant || (currentTenant.ownerId && currentTenant.ownerId !== ownerContextOwnerId)) {
          return false;
        }
        if (!currentTenant.ownerId) {
          await transaction.tenant.update({
            where: { id: tenantId },
            data: { ownerId: ownerContextOwnerId },
          });
        }
        return true;
      }, { isolationLevel: "Serializable" });
      if (!linkedToOwner) {
        return NextResponse.json(
          { error: "This tenant account is already linked to another property owner. Contact them to resolve it." },
          { status: 409 },
        );
      }
    } catch (error) {
      console.error("Unable to link tenant account to owner.", error);
      return NextResponse.json({ error: "Unable to link your tenant account to this owner." }, { status: 503 });
    }
  }

  let token: string;
  try {
    token = createSessionToken(mobileNumber, "TENANT", tenantId);
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Session setup failed." },
      { status: 503 },
    );
  }
  const response = NextResponse.json({
    success: true,
    ...(request.headers.get("x-rent-sync-client") === "mobile" ? { token } : {}),
  });
  response.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
  });
  return response;
}
