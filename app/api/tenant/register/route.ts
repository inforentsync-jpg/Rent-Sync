import { NextResponse } from "next/server";
import { prisma } from "@/lib/database";
import { createSessionToken, SESSION_COOKIE } from "@/lib/session";
import { shouldUseDatabase } from "@/lib/storage-mode";
import { resolveTenantAadhaarNumber, TenantAadhaarError } from "@/lib/tenant-aadhaar";
import { verifyTenantOwnerContextToken } from "@/lib/tenant-owner-context";
import { uppercaseBusinessText } from "@/lib/uppercase-business-text";

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = uppercaseBusinessText(await request.json());
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  if (
    !body ||
    typeof body !== "object" ||
    !("fullName" in body) ||
    typeof body.fullName !== "string" ||
    !("mobileNumber" in body) ||
    typeof body.mobileNumber !== "string" ||
    !("aadhaarNumber" in body) ||
    typeof body.aadhaarNumber !== "string" ||
    ("ownerContextToken" in body &&
      body.ownerContextToken !== undefined &&
      typeof body.ownerContextToken !== "string")
  ) {
    return NextResponse.json(
      { error: "Name, mobile number, and Aadhaar number are required." },
      { status: 400 },
    );
  }

  const fullName = body.fullName.trim();
  const aadhaarNumber = body.aadhaarNumber.replace(/\D/g, "");
  const ownerContextToken =
    "ownerContextToken" in body && typeof body.ownerContextToken === "string"
      ? body.ownerContextToken
      : undefined;
  const tenantOwnerId = ownerContextToken
    ? verifyTenantOwnerContextToken(ownerContextToken)
    : null;
  if (ownerContextToken && !tenantOwnerId) {
    return NextResponse.json(
      { error: "This tenant access link is invalid or has expired. Ask the owner for a new link." },
      { status: 400 },
    );
  }
  const mobileDigits = body.mobileNumber.replace(/\D/g, "");
  const mobileNumber = mobileDigits.length === 10 ? `91${mobileDigits}` : mobileDigits;
  if (!fullName || fullName.length > 120) {
    return NextResponse.json({ error: "Enter your name (up to 120 characters)." }, { status: 400 });
  }
  if (!/^\d{12}$/.test(aadhaarNumber)) {
    return NextResponse.json({ error: "Aadhaar number must contain exactly 12 digits." }, { status: 400 });
  }
  if (!/^\d{10,15}$/.test(mobileNumber)) {
    return NextResponse.json({ error: "Enter a valid mobile number." }, { status: 400 });
  }
  if (!shouldUseDatabase()) {
    return NextResponse.json(
      { error: "Tenant self-registration requires database storage." },
      { status: 503 },
    );
  }

  let token: string;
  try {
    token = createSessionToken(mobileNumber, "TENANT");
  } catch (error) {
    console.error("Unable to prepare tenant registration.", error);
    return NextResponse.json({ error: "Unable to prepare tenant registration." }, { status: 503 });
  }

  try {
    if (tenantOwnerId) {
      const owner = await prisma.propertyOwner.findUnique({
        where: { id: tenantOwnerId },
        select: { id: true },
      });
      if (!owner) {
        return NextResponse.json({ error: "The owner account for this link no longer exists." }, { status: 400 });
      }
    }
    const existingAadhaar = await prisma.tenant.findFirst({
      where: { aadhaarNumber },
      select: { id: true },
    });
    if (existingAadhaar) {
      return NextResponse.json(
        { error: "This Aadhaar number already has a tenant account. Sign in instead." },
        { status: 409 },
      );
    }
    const existingMobile = await prisma.tenant.findUnique({
      where: { mobileNumber },
      select: { id: true },
    });
    if (existingMobile) {
      return NextResponse.json(
        { error: "This mobile number is already registered. Contact the property owner to link your account." },
        { status: 409 },
      );
    }

    await prisma.$transaction(async (transaction) => {
      const resolvedAadhaarNumber = await resolveTenantAadhaarNumber(
        transaction,
        aadhaarNumber,
        null,
      );
      return transaction.tenant.create({
        data: {
          ownerId: tenantOwnerId,
          fullName,
          mobileNumber,
          aadhaarNumber: resolvedAadhaarNumber,
        },
        select: { id: true },
      });
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error instanceof TenantAadhaarError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (error && typeof error === "object" && "code" in error && error.code === "P2034") {
      return NextResponse.json(
        { error: "That Aadhaar number or mobile number was registered at the same time. Sign in or try again." },
        { status: 409 },
      );
    }
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      return NextResponse.json(
        { error: "That Aadhaar number or mobile number is already registered. Sign in or contact the property owner." },
        { status: 409 },
      );
    }
    console.error("Unable to create tenant account.", error);
    return NextResponse.json(
      { error: "Unable to create your tenant account. Check the database connection and migrations." },
      { status: 503 },
    );
  }

  const response = NextResponse.json({ success: true });
  response.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
  });
  return response;
}
