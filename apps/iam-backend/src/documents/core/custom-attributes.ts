import type { DbClient } from "@backend/platform/db";
import { customAttributeDefinitions } from "@backend/platform/db/schema/public";
import type { CustomAttributeEntityType } from "@iam/contracts-core/custom-attributes";
import type { SQLWrapper } from "drizzle-orm";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DocumentCustomAttributeDefinition } from "./custom-attribute-fields";

export {
  type DocumentCustomAttributeDefinition,
  documentCustomAttributeFields,
  hasCustomAttributeValues,
} from "./custom-attribute-fields";

export function customAttributeKeyExists(column: SQLWrapper, code: string) {
  return sql`${column} ? ${code}`;
}

export async function loadEnabledDocumentCustomAttributeDefinitions(
  db: DbClient,
  entityTypes: CustomAttributeEntityType[],
): Promise<DocumentCustomAttributeDefinition[]> {
  if (entityTypes.length === 0) return [];
  const { entityType, code, enabled } = customAttributeDefinitions;
  return await db
    .select({ entityType, code, enabled })
    .from(customAttributeDefinitions)
    .where(and(inArray(entityType, entityTypes), eq(enabled, true)));
}
