import nextEnv from "@next/env";
import { PrismaClient } from "@prisma/client";

const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd());

const prisma = new PrismaClient();

const plans = [
  {
    table: "property_owners",
    fields: [
      "fullName", "email", "fullAddress", "addressLine1", "addressLine2",
      "district", "state", "city", "fatherName",
    ],
  },
  {
    table: "buildings",
    fields: ["name", "address", "city", "state", "panchayat", "ownerName"],
  },
  { table: "companies", fields: ["name"] },
  {
    table: "assets",
    fields: ["name", "assetType", "unitNumber", "ward", "roomNumber"],
  },
  {
    table: "tenants",
    fields: [
      "fullName", "businessName", "businessNature", "fullAddress",
      "addressLine1", "addressLine2", "district", "state", "city",
      "fatherName", "email",
    ],
  },
  {
    table: "rental_agreements",
    fields: ["agreementNumber", "terms", "importantTerms"],
  },
  {
    table: "archived_rental_agreements",
    fields: [
      "agreementNumber", "terms", "importantTerms", "tenantName", "assetName",
      "assetType", "unitNumber", "buildingName", "buildingAddress", "city",
      "state", "templateTerms",
    ],
  },
  { table: "owner_term_templates", fields: ["name"] },
  { table: "owner_term_items", fields: ["text"] },
];

function quoteIdentifier(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function buildWhereClause(fields) {
  return fields
    .map((field) => {
      const column = quoteIdentifier(field);
      return `${column} IS DISTINCT FROM UPPER(${column})`;
    })
    .join(" OR ");
}

async function countCaseInsensitiveDuplicates(query) {
  const result = await prisma.$queryRawUnsafe(query);
  return Number(result[0]?.count ?? 0);
}

async function verifyNoUniqueValueCollisions() {
  const checks = [
    {
      label: "asset unit numbers within a building",
      query: `
        SELECT COUNT(*)::int AS count
        FROM (
          SELECT 1
          FROM "assets"
          GROUP BY "buildingId", UPPER("unitNumber")
          HAVING COUNT(*) > 1
        ) AS collisions
      `,
    },
    {
      label: "rental agreement numbers",
      query: `
        SELECT COUNT(*)::int AS count
        FROM (
          SELECT 1
          FROM "rental_agreements"
          GROUP BY UPPER("agreementNumber")
          HAVING COUNT(*) > 1
        ) AS collisions
      `,
    },
  ];

  for (const check of checks) {
    const count = await countCaseInsensitiveDuplicates(check.query);
    if (count > 0) {
      throw new Error(
        `Found ${count} case-insensitive collision group(s) for ${check.label}; no data was changed.`,
      );
    }
  }
}

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required.");
  }

  await verifyNoUniqueValueCollisions();

  const previews = [];
  for (const plan of plans) {
    const result = await prisma.$queryRawUnsafe(
      `SELECT COUNT(*)::int AS count FROM ${quoteIdentifier(plan.table)} WHERE ${buildWhereClause(plan.fields)}`,
    );
    previews.push({ table: plan.table, count: Number(result[0]?.count ?? 0) });
  }

  if (!process.argv.includes("--apply")) {
    console.log("Dry run only; no records were changed.");
    for (const preview of previews) {
      console.log(`${preview.table}: ${preview.count} record(s) need text uppercasing`);
    }
    console.log("Apply with: npm run data:uppercase-existing-records -- --apply");
    return;
  }

  const updated = await prisma.$transaction(
    async (transaction) => {
      const counts = [];
      for (const plan of plans) {
        const count = await transaction.$executeRawUnsafe(
          `UPDATE ${quoteIdentifier(plan.table)} SET ${plan.fields
            .map((field) => {
              const column = quoteIdentifier(field);
              return `${column} = UPPER(${column})`;
            })
            .join(", ")} WHERE ${buildWhereClause(plan.fields)}`,
        );
        counts.push({ table: plan.table, count });
      }
      return counts;
    },
    { maxWait: 10000, timeout: 300000 },
  );

  console.log("Uppercase data update committed:");
  for (const result of updated) {
    console.log(`${result.table}: ${result.count} record(s) updated`);
  }
}

try {
  await main();
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Unable to uppercase existing records.",
  );
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
