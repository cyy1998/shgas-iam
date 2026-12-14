import { selectActiveCustomAttributeValues } from "@backend/directory/domain/custom-attributes/custom-attribute.rules";
import type { CustomAttributeDefinition, CustomAttributeValues } from "@iam/contracts-core/custom-attributes";

export type DocumentCustomAttributeDefinition = Pick<CustomAttributeDefinition, "entityType" | "code" | "enabled">;

export function hasCustomAttributeValues(values: CustomAttributeValues) {
  return Object.keys(values).length > 0;
}

export function documentCustomAttributeFields(
  values: CustomAttributeValues,
  definitions: readonly DocumentCustomAttributeDefinition[],
): { customAttributes?: CustomAttributeValues } {
  if (!hasCustomAttributeValues(values)) return {};
  const customAttributes = selectActiveCustomAttributeValues(values, definitions);
  return hasCustomAttributeValues(customAttributes) ? { customAttributes } : {};
}
