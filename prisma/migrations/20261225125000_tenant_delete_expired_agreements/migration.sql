ALTER TABLE "rental_agreements"
ALTER COLUMN "tenantId" DROP NOT NULL;

ALTER TABLE "rental_agreements"
DROP CONSTRAINT "rental_agreements_tenantId_fkey";

ALTER TABLE "rental_agreements"
ADD CONSTRAINT "rental_agreements_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
