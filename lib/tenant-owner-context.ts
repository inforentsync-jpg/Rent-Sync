import { createHmac, timingSafeEqual } from "node:crypto";

const TOKEN_LIFETIME_SECONDS = 60 * 60 * 24 * 30;
const TOKEN_PURPOSE = "tenant-owner-context";

type TenantOwnerContextPayload = {
  ownerId: string;
  expiresAt: number;
  purpose: typeof TOKEN_PURPOSE;
};

function getAuthSecret() {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("AUTH_SECRET must be configured with at least 32 characters.");
  }
  return secret;
}

function sign(value: string) {
  return createHmac("sha256", getAuthSecret())
    .update(`${TOKEN_PURPOSE}:${value}`)
    .digest("base64url");
}

export function createTenantOwnerContextToken(ownerId: string) {
  if (!ownerId) throw new Error("An owner ID is required.");
  const payload: TenantOwnerContextPayload = {
    ownerId,
    expiresAt: Math.floor(Date.now() / 1000) + TOKEN_LIFETIME_SECONDS,
    purpose: TOKEN_PURPOSE,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${sign(encoded)}`;
}

export function verifyTenantOwnerContextToken(token: string | undefined) {
  if (!token || token.length > 2048) return null;
  const [encoded, signature, ...extraParts] = token.split(".");
  if (!encoded || !signature || extraParts.length) return null;

  const expected = Buffer.from(sign(encoded));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }

  try {
    const payload = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as Partial<TenantOwnerContextPayload>;
    if (
      typeof payload.ownerId !== "string" ||
      !payload.ownerId ||
      payload.purpose !== TOKEN_PURPOSE ||
      typeof payload.expiresAt !== "number" ||
      payload.expiresAt <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return payload.ownerId;
  } catch {
    return null;
  }
}
