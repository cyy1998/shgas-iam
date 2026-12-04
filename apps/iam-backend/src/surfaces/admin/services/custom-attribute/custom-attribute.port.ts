import type { CustomAttributeDefinition, CustomAttributeEntityType } from "@iam/contracts-core/custom-attributes";

export type DefinitionRecord = CustomAttributeDefinition & { id: number };
export type DefinitionChanges = Partial<
  Pick<CustomAttributeDefinition, "displayName" | "description" | "orderNum" | "options" | "enabled">
>;

export interface CustomAttributeDefinitionReader {
  list: (entityType: CustomAttributeEntityType, enabledOnly?: boolean) => Promise<CustomAttributeDefinition[]>;
}

export interface CustomAttributeValueWritePort {
  lockForValues: (entityType: CustomAttributeEntityType, codes: string[]) => Promise<CustomAttributeDefinition[]>;
}
