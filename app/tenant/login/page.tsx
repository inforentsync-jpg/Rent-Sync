import type { Metadata } from "next";
import TenantLoginForm from "@/components/tenant-login-form";
import { getTenantSession } from "@/lib/session";
import { redirect } from "next/navigation";

export const metadata: Metadata = {
  title: "Mullath Arcades",
  description: "Enter your Aadhaar number to view agreements.",
};

export default async function TenantLoginPage({
  searchParams,
}: {
  searchParams: Promise<{ ownerContext?: string | string[] }>;
}) {
  const params = await searchParams;
  const ownerContextToken =
    typeof params.ownerContext === "string" ? params.ownerContext : undefined;
  if ((await getTenantSession()) && !ownerContextToken) redirect("/tenant/dashboard");
  return (
    <main className="grid min-h-screen place-items-center bg-[#f3f5f2] px-5 py-10">
      <section className="w-full max-w-[460px] rounded-[28px] border border-white bg-white p-8 shadow-[0_25px_80px_-24px_rgba(21,57,39,0.19)]">
        <h1 className="text-[29px] font-semibold tracking-[-0.05em] text-[#17251d]">Mullath Arcades</h1>
        <p className="mt-3 text-[13px] leading-6 text-[#79867e]">Enter your Aadhaar number to view agreements.</p>
        <TenantLoginForm ownerContextToken={ownerContextToken} />
      </section>
    </main>
  );
}
