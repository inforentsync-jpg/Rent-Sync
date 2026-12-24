import { File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import type { MobileSession } from "./session";
import { readApiBaseUrl } from "./session";

type RequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  token?: string;
  cache?: RequestCache;
};

export async function apiRequest<T>(path: string, options: RequestOptions = {}) {
  const baseUrl = await readApiBaseUrl();

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: options.method ?? "GET",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "x-rent-sync-client": "mobile",
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      ...(options.cache ? { cache: options.cache } : {}),
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
  } catch {
    throw new Error("Could not reach Rent-Sync. Check your internet connection and try again.");
  }

  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
        ? payload.error
        : "The request could not be completed.";
    throw new Error(message);
  }

  return payload as T;
}

const loginPath: Record<MobileSession["role"], string> = {
  OWNER: "/api/owner/login",
  TENANT: "/api/tenant/login",
  SUPER_ADMIN: "/api/auth/login",
};

export async function signIn(
  role: MobileSession["role"],
  mobileNumber: string,
  password: string,
) {
  const response = await apiRequest<{ success: boolean; token?: string }>(loginPath[role], {
    method: "POST",
    body:
      role === "SUPER_ADMIN"
        ? { mobileNumber, password }
        : { mobileNumber, password, method: "password" },
  });

  if (!response.token) {
    throw new Error("Sign-in succeeded but no mobile session was returned.");
  }

  return { token: response.token, role, mobileNumber: mobileNumber.replace(/\D/g, "") };
}

export async function registerOwner(
  fullName: string,
  mobileNumber: string,
  password: string,
) {
  const response = await apiRequest<{ success: boolean; token?: string }>("/api/owner/register", {
    method: "POST",
    body: { fullName, mobileNumber, password },
  });
  if (!response.token) {
    throw new Error("Registration succeeded but no mobile session was returned.");
  }

  return {
    token: response.token,
    role: "OWNER" as const,
    mobileNumber: mobileNumber.replace(/\D/g, ""),
  };
}

export function authenticatedRequest<T>(
  session: MobileSession,
  path: string,
  options: Omit<RequestOptions, "token"> = {},
) {
  return apiRequest<T>(path, { ...options, token: session.token });
}

export function getOwnerPortfolio<T>(session: MobileSession) {
  return authenticatedRequest<T>(session, "/api/owner/portfolio", { cache: "no-store" });
}

export function getTenantShareLinks<T>(session: MobileSession) {
  return authenticatedRequest<T>(session, "/api/owner/tenants/share-links");
}

export function createTenantShareLink<T>(session: MobileSession, tenantId: string) {
  return authenticatedRequest<T>(
    session,
    `/api/owner/tenants/${encodeURIComponent(tenantId)}/share`,
    { method: "POST" },
  );
}

export function createTenantPublicProfileLink<T>(session: MobileSession, tenantId: string) {
  return createTenantShareLink<T>(session, tenantId);
}

export function revokeTenantShareLink<T>(session: MobileSession, tenantId: string) {
  return authenticatedRequest<T>(
    session,
    `/api/owner/tenants/${encodeURIComponent(tenantId)}/share`,
    { method: "DELETE" },
  );
}

export function getTenantPublicProfileLinks<T>(session: MobileSession) {
  return getTenantShareLinks<T>(session);
}

export function resetTenantProfileDetails<T>(session: MobileSession, tenantId: string) {
  return authenticatedRequest<T>(
    session,
    `/api/owner/tenants/${encodeURIComponent(tenantId)}/reset-details`,
    { method: "POST" },
  );
}

export function getTenantAgreements<T>(session: MobileSession) {
  return authenticatedRequest<T>(session, "/api/tenant/agreements");
}

export function getAdminAccounts<T>(session: MobileSession) {
  return authenticatedRequest<T>(session, "/api/admin/accounts/password");
}

export function createPortfolioItem<T>(
  session: MobileSession,
  body: Record<string, unknown>,
) {
  return authenticatedRequest<T>(session, "/api/owner/portfolio", {
    method: "POST",
    body,
  });
}

export function updatePortfolioItem<T>(
  session: MobileSession,
  body: Record<string, unknown>,
) {
  return authenticatedRequest<T>(session, "/api/owner/portfolio", {
    method: "PATCH",
    body,
  });
}

export function deletePortfolioItem<T>(
  session: MobileSession,
  kind: string,
  id: string,
) {
  return authenticatedRequest<T>(session, "/api/owner/portfolio", {
    method: "DELETE",
    body: { kind, id },
  });
}

export function updateOwnerProfile<T>(
  session: MobileSession,
  body: Record<string, unknown>,
) {
  return authenticatedRequest<T>(session, "/api/owner/profile", {
    method: "PATCH",
    body,
  });
}

export function saveAgreementDetails<T>(
  session: MobileSession,
  agreementId: string,
  body: Record<string, unknown>,
) {
  return authenticatedRequest<T>(session, `/api/agreements/${encodeURIComponent(agreementId)}/details`, {
    method: "PATCH",
    body,
  });
}

export function resetAccountPassword<T>(
  session: MobileSession,
  accountType: "OWNER" | "TENANT",
  mobileNumber: string,
  password: string,
) {
  return authenticatedRequest<T>(session, "/api/admin/accounts/password", {
    method: "POST",
    body: { accountType, mobileNumber, password },
  });
}

export function saveOwnerTerms<T>(session: MobileSession, body: Record<string, unknown>) {
  return authenticatedRequest<T>(session, "/api/owner/terms", {
    method: "POST",
    body,
  });
}

export function mergeOwnerAgreements<T>(session: MobileSession, body: Record<string, unknown> | unknown[]) {
  return authenticatedRequest<T>(session, "/api/owner/agreements/merge", {
    method: "POST",
    body,
  });
}

export function splitOwnerAgreement<T>(session: MobileSession, agreementId: string) {
  return authenticatedRequest<T>(session, `/api/owner/agreements/${encodeURIComponent(agreementId)}/split`, {
    method: "POST",
  });
}

export async function downloadOwnerAgreementDocument(
  session: MobileSession,
  agreementId: string,
  format: "pdf" | "word",
): Promise<{ blob: Blob; filename: string }> {
  const baseUrl = await readApiBaseUrl();

  const response = await fetch(
    `${baseUrl}/api/owner/agreements/${encodeURIComponent(agreementId)}/${format === "word" ? "word" : "pdf"}`,
    {
      method: "GET",
      headers: {
        Accept: format === "word"
          ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          : "application/pdf",
        "x-rent-sync-client": "mobile",
        Authorization: `Bearer ${session.token}`,
      },
    },
  );

  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const message =
      payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
        ? payload.error
        : "Unable to download the agreement document.";
    throw new Error(message);
  }

  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") ?? "";
  const rawFilename =
    /filename\*=([^;]+)/i.exec(disposition)?.[1] ??
    /filename=(?:"|)?([^;"\n]+)(?:"|)?/i.exec(disposition)?.[1];
  const filename = rawFilename
    ? decodeURIComponent(rawFilename.replace(/^UTF-8''/i, "").replace(/"/g, ""))
    : `${agreementId}.${format === "word" ? "docx" : "pdf"}`;

  return { blob, filename };
}

export async function shareAgreementPdf(
  session: MobileSession,
  agreementId: string,
  agreementNumber: string,
) {
  const baseUrl = await readApiBaseUrl();
  if (!(await Sharing.isAvailableAsync())) {
    throw new Error("Agreement sharing is not available on this device.");
  }

  const filename = `${agreementNumber.replace(/[^A-Za-z0-9_-]/g, "") || "rental-agreement"}.pdf`;
  const destination = new File(Paths.cache, filename);
  const file = await File.downloadFileAsync(
    `${baseUrl}/api/owner/agreements/${encodeURIComponent(agreementId)}/pdf`,
    destination,
    {
      idempotent: true,
      headers: {
        Authorization: `Bearer ${session.token}`,
        "x-rent-sync-client": "mobile",
      },
    },
  );

  await Sharing.shareAsync(file.uri, {
    mimeType: "application/pdf",
    dialogTitle: "Share rental agreement",
    UTI: "com.adobe.pdf",
  });
}