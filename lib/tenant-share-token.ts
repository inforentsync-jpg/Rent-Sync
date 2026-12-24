import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { prisma } from "@/lib/database";

function getEncryptionKey() {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("AUTH_SECRET must be configured with at least 32 characters.");
  }
  return createHash("sha256").update(secret).digest();
}

export function encryptTenantShareToken(token: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
}

export function decryptTenantShareToken(encrypted: string) {
  const [version, ivValue, tagValue, ciphertextValue] = encrypted.split(".");
  if (version !== "v1" || !ivValue || !tagValue || !ciphertextValue) {
    throw new Error("Stored tenant share link has an unsupported format.");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    getEncryptionKey(),
    Buffer.from(ivValue, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagValue, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextValue, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export function createTenantShareToken() {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    tokenHash: createHash("sha256").update(token).digest("hex"),
    tokenEncrypted: encryptTenantShareToken(token),
  };
}

export async function getOrCreateTenantShareToken(tenantId: string) {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { publicShareTokenEncrypted: true },
  });
  if (!tenant) throw new Error("Tenant account was not found.");
  if (tenant.publicShareTokenEncrypted) {
    return decryptTenantShareToken(tenant.publicShareTokenEncrypted);
  }

  const share = createTenantShareToken();
  const updated = await prisma.tenant.updateMany({
    where: { id: tenantId, publicShareTokenEncrypted: null },
    data: {
      publicShareTokenHash: share.tokenHash,
      publicShareTokenEncrypted: share.tokenEncrypted,
    },
  });
  if (updated.count === 1) return share.token;

  const latest = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { publicShareTokenEncrypted: true },
  });
  if (!latest?.publicShareTokenEncrypted) {
    throw new Error("Unable to create a tenant share link.");
  }
  return decryptTenantShareToken(latest.publicShareTokenEncrypted);
}
