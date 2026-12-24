import type { Prisma } from "@prisma/client";

export async function syncAgreementAmountsFromAssets(
  transaction: Prisma.TransactionClient,
  assetIds: string[],
) {
  const distinctAssetIds = [...new Set(assetIds)];
  if (!distinctAssetIds.length) return;
  const agreements = await transaction.rentalAgreement.findMany({
    where: {
      mergedIntoAgreementId: null,
      status: { in: ["ACTIVE", "DRAFT"] },
      OR: [
        { assetId: { in: distinctAssetIds } },
        { mergedMembers: { some: { assetId: { in: distinctAssetIds } } } },
      ],
    },
    select: {
      id: true,
      assetId: true,
      mergedMembers: { select: { assetId: true } },
    },
  });
  for (const agreement of agreements) {
    const memberAssetIds = [...new Set([
      agreement.assetId,
      ...agreement.mergedMembers.map((member) => member.assetId),
    ])];
    const amounts = await transaction.asset.aggregate({
      where: { id: { in: memberAssetIds } },
      _sum: { monthlyRent: true, securityDeposit: true },
    });
    await transaction.rentalAgreement.update({
      where: { id: agreement.id },
      data: {
        monthlyRent: amounts._sum.monthlyRent ?? 0,
        securityDeposit: amounts._sum.securityDeposit ?? 0,
      },
    });
  }
}
