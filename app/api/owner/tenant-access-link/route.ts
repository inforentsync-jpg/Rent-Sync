import { NextResponse } from "next/server";
import { prisma } from "@/lib/database";
import { getOwnerSession } from "@/lib/session";
import { shouldUseDatabase } from "@/lib/storage-mode";
import { createTenantOwnerContextToken } from "@/lib/tenant-owner-context";

export async function POST() {
  const session = await getOwnerSession();
  if (!session) {
    return NextResponse.json({ error: "Owner sign-in is required." }, { status: 401 });
  }
  if (!shouldUseDatabase()) {
    return NextResponse.json(
      { error: "Tenant access links require database storage." },
      { status: 503 },
    );
  }

  try {
    const owner = await prisma.propertyOwner.findUnique({
      where: { mobileNumber: session.mobileNumber },
      select: { id: true },
    });
    if (!owner) {
      return NextResponse.json({ error: "The owner account could not be found." }, { status: 404 });
    }
    return NextResponse.json({
      token: createTenantOwnerContextToken(owner.id),
    });
  } catch (error) {
    console.error("Unable to create tenant access link.", error);
    return NextResponse.json({ error: "Unable to create tenant access link." }, { status: 503 });
  }
}
