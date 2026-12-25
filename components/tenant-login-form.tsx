"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function TenantLoginForm({
  ownerContextToken,
}: {
  ownerContextToken?: string;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [aadhaar, setAadhaar] = useState("");
  const [mobile, setMobile] = useState("");
  const [fullName, setFullName] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function continueWithAadhaar() {
    const aadhaarNumber = aadhaar.replace(/\D/g, "");
    if (!/^\d{12}$/.test(aadhaarNumber)) {
      setMessage("Enter your 12-digit Aadhaar number.");
      return;
    }

    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/tenant/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ aadhaarNumber, ownerContextToken }),
      });
      const payload = await response.json();
      if (response.status === 404) {
        setMode("register");
        return;
      }
      if (!response.ok) throw new Error(payload.error || "Unable to sign in.");
      router.replace("/tenant/dashboard");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to complete sign-in.");
    } finally {
      setBusy(false);
    }
  }

  async function registerWithAadhaar() {
    const aadhaarNumber = aadhaar.replace(/\D/g, "");
    const mobileNumber = mobile.replace(/\D/g, "");
    if (!fullName.trim()) {
      setMessage("Enter your full name.");
      return;
    }
    if (!/^\d{12}$/.test(aadhaarNumber)) {
      setMessage("Enter your 12-digit Aadhaar number.");
      return;
    }
    if (!/^\d{10}$/.test(mobileNumber)) {
      setMessage("Enter your 10-digit mobile number.");
      return;
    }

    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/tenant/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fullName,
          mobileNumber: `91${mobileNumber}`,
          aadhaarNumber,
          ownerContextToken,
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Unable to create your tenant account.");
      router.replace("/tenant/dashboard");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to create your tenant account.");
    } finally {
      setBusy(false);
    }
  }

  async function continueFlow() {
    if (mode === "register") {
      await registerWithAadhaar();
    } else {
      await continueWithAadhaar();
    }
  }

  return (
    <form
      className="mt-6"
      onSubmit={(event) => {
        event.preventDefault();
        void continueFlow();
      }}
    >
      <input
        id="tenant-aadhaar"
        aria-label="Aadhaar number"
        autoComplete="off"
        inputMode="numeric"
        maxLength={12}
        value={aadhaar}
        onChange={(event) => {
          setAadhaar(event.target.value.replace(/\D/g, ""));
          if (mode === "register") {
            setMode("login");
            setMessage("");
          }
        }}
        className="h-[48px] w-full rounded-xl border border-[#e3eae4] bg-[#fbfcfb] px-4 text-[13px] text-[#243a2e] outline-none placeholder:text-[#abb5ad] focus:border-[#6eaa83]"
      />

      {mode === "register" ? (
        <>
          <input
            id="tenant-name"
            aria-label="Full name"
            autoComplete="name"
            maxLength={120}
            placeholder="Full name"
            value={fullName}
            onChange={(event) => setFullName(event.target.value)}
            className="mt-5 h-[48px] w-full rounded-xl border border-[#e3eae4] bg-[#fbfcfb] px-4 text-[13px] outline-none placeholder:text-[#abb5ad] focus:border-[#6eaa83]"
          />
          <input
            id="tenant-registration-mobile"
            aria-label="Mobile number"
            autoComplete="tel-national"
            inputMode="numeric"
            maxLength={10}
            placeholder="Mobile number"
            value={mobile}
            onChange={(event) => setMobile(event.target.value.replace(/\D/g, ""))}
            className="mt-4 h-[48px] w-full rounded-xl border border-[#e3eae4] bg-[#fbfcfb] px-4 text-[13px] outline-none placeholder:text-[#abb5ad] focus:border-[#6eaa83]"
          />
        </>
      ) : null}
      <button
        type="submit"
        disabled={
          busy ||
          aadhaar.replace(/\D/g, "").length !== 12 ||
          (mode === "register" && (!fullName.trim() || mobile.replace(/\D/g, "").length !== 10))
        }
        className="mt-5 flex h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-[#176b4b] px-4 text-[13px] font-semibold text-white transition hover:bg-[#10583c] disabled:opacity-60"
      >
        Continue
      </button>
      {message ? (
        <p role="alert" className="mt-3 rounded-lg bg-[#fff4ed] px-3 py-2 text-[11px] leading-4 text-[#995634]">
          {message}
        </p>
      ) : null}
    </form>
  );
}
