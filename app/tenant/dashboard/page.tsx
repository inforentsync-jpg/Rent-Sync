import { redirect } from "next/navigation";
import { prisma } from "@/lib/database";
import { getTenantSession } from "@/lib/session";
import { getOrCreateTenantShareToken } from "@/lib/tenant-share-token";

export default async function TenantDashboardPage() {
  const session = await getTenantSession();
  if (!session) redirect("/tenant/login");
  const tenant = await prisma.tenant.findUnique({
    where: session.tenantId
      ? { id: session.tenantId }
      : { mobileNumber: session.mobileNumber },
    select: { id: true },
  });
  if (!tenant) redirect("/tenant/login");
  const token = await getOrCreateTenantShareToken(tenant.id);
  redirect(`/share/tenant/${encodeURIComponent(token)}`);
}
