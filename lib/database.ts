import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

type PrismaConnectionError = {
  code?: string;
};

function isTransientConnectionError(error: unknown) {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    ((error as PrismaConnectionError).code === "P1001" ||
      (error as PrismaConnectionError).code === "P1017")
  );
}

export async function withDatabaseRetry<T>(
  operation: () => Promise<T>,
  attempts = 3,
) {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isTransientConnectionError(error) || attempt === attempts - 1) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw lastError;
}
