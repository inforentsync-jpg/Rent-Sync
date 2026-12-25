import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/database";
import { shouldUseDatabase } from "@/lib/storage-mode";

export const dynamic = "force-dynamic";

export async function POST(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  if (!shouldUseDatabase()) {
    return NextResponse.json(
      { error: "Tenant asset updates are unavailable in local demo storage." },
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
      select: { id: true },
    });
    if (!tenant) {
      return NextResponse.json({ error: "This shared tenant page is unavailable." }, { status: 404 });
    }

    const result = await prisma.$transaction(async (transaction) => {
      const assignments = await transaction.assetTenant.findMany({
        where: { tenantId: tenant.id },
        select: { assetId: true },
      });
      const assetIds = assignments.map(({ assetId }) => assetId);
      if (!assetIds.length) {
        return { removedAssetCount: 0, expiredAgreementCount: 0 };
      }

      const expiredAgreements = await transaction.rentalAgreement.updateMany({
        where: {
          tenantId: tenant.id,
          assetId: { in: assetIds },
          mergedIntoAgreementId: null,
          status: "ACTIVE",
        },
        data: { status: "EXPIRED" },
      });
      const removedAssignments = await transaction.assetTenant.deleteMany({
        where: { tenantId: tenant.id, assetId: { in: assetIds } },
      });
      return {
        removedAssetCount: removedAssignments.count,
        expiredAgreementCount: expiredAgreements.count,
      };
    }, { isolationLevel: "Serializable" });
    if (!result.removedAssetCount) {
      return NextResponse.json(
        { error: "There are no assigned assets to vacate." },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }

    return NextResponse.json(
      result,
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "P2034"
    ) {
      return NextResponse.json(
        { error: "The tenant or asset assignment changed while vacating. Refresh the page and try again." },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }
    console.error("Unable to vacate public tenant assets.", error);
    return NextResponse.json(
      { error: "Unable to vacate these assets right now." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
