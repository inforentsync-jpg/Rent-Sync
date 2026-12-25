const uppercaseFields = new Set([
  "name",
  "fullName",
  "ownerFullName",
  "tenantFullName",
  "fatherName",
  "ownerFatherName",
  "tenantFatherName",
  "email",
  "fullAddress",
  "ownerFullAddress",
  "tenantFullAddress",
  "address",
  "addressLine1",
  "ownerAddressLine1",
  "tenantAddressLine1",
  "addressLine2",
  "ownerAddressLine2",
  "tenantAddressLine2",
  "district",
  "ownerDistrict",
  "tenantDistrict",
  "state",
  "ownerState",
  "tenantState",
  "city",
  "ownerCity",
  "tenantCity",
  "panchayat",
  "buildingPanchayat",
  "ownerName",
  "tenantName",
  "businessName",
  "tenantBusinessName",
  "businessNature",
  "tenantBusinessNature",
  "companyName",
  "buildingName",
  "assetName",
  "buildingAddress",
  "buildingCity",
  "buildingState",
  "assetType",
  "unitNumber",
  "ward",
  "assetWard",
  "roomNumber",
  "assetRoomNumber",
  "agreementNumber",
  "terms",
  "importantTerms",
  "templateTerms",
  "text",
  "description",
  "note",
  "notes",
  "occupation",
  "designation",
  "firstName",
  "middleName",
  "lastName",
]);

export function uppercaseBusinessText(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(uppercaseBusinessText);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      uppercaseFields.has(key) && typeof item === "string"
        ? item.toUpperCase()
        : uppercaseBusinessText(item),
    ]),
  );
}
