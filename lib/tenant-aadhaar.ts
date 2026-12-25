import type { Prisma } from "@prisma/client";

export const TENANT_AADHAAR_ALREADY_LINKED =
  "This Aadhaar number is already linked to another tenant record. Use the existing tenant record or contact the property owner.";
export const TENANT_AADHAAR_LOCKED =
  "Aadhaar number cannot be changed after it is saved. Contact the property owner to correct it.";

export class TenantAadhaarError extends Error {}

export function normalizeTenantAadhaarNumber(value: string | null | undefined) {
  return value?.replace(/\D/g, "") ?? "";
}

export async function resolveTenantAadhaarNumber(
  client: Pick<Prisma.TransactionClient, "tenant">,
  submittedValue: string | null | undefined,
  currentValue: string | null | undefined,
  tenantId?: string,
) {
  const currentAadhaarNumber = normalizeTenantAadhaarNumber(currentValue);
  const submittedAadhaarNumber = normalizeTenantAadhaarNumber(submittedValue);

  if (
    currentAadhaarNumber &&
    submittedAadhaarNumber &&
    currentAadhaarNumber !== submittedAadhaarNumber
  ) {
    throw new TenantAadhaarError(TENANT_AADHAAR_LOCKED);
  }

  const aadhaarNumber = currentAadhaarNumber || submittedAadhaarNumber;
  if (aadhaarNumber && !currentAadhaarNumber) {
    const duplicate = await client.tenant.findFirst({
      where: {
        aadhaarNumber,
        ...(tenantId ? { id: { not: tenantId } } : {}),
      },
      select: { id: true },
    });
    if (duplicate) throw new TenantAadhaarError(TENANT_AADHAAR_ALREADY_LINKED);
  }

  return aadhaarNumber || null;
}
