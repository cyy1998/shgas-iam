import type { Database } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { firstRow } from "@backend/platform/db/query-utils";
import {
  CUSTOM_ATTRIBUTE_DEFINITION_CODE_UNIQUE,
  customAttributeDefinitions as definitions,
} from "@backend/platform/db/schema/public";
import { CustomError } from "@backend/platform/runtime/errors";
import type { SqlSession } from "@backend/platform/unit-of-work";
import type { CustomAttributeDefinition, CustomAttributeEntityType } from "@iam/contracts-core/custom-attributes";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { and, eq, inArray } from "drizzle-orm";
import type { DefinitionKey } from "../admin-schema";

export type DefinitionRecord = CustomAttributeDefinition & { id: number };
export type DefinitionChanges = Partial<
  Pick<CustomAttributeDefinition, "displayName" | "description" | "orderNum" | "options" | "enabled">
>;

export function createCustomAttributeRepository(db: Database | SqlSession) {
  return {
    async list(entityType: CustomAttributeEntityType, enabledOnly = false): Promise<CustomAttributeDefinition[]> {
      return await db
        .select()
        .from(definitions)
        .where(and(eq(definitions.entityType, entityType), enabledOnly ? eq(definitions.enabled, true) : undefined))
        .orderBy(definitions.orderNum, definitions.code);
    },

    // Object updates hold their object lock first. Definition edits lock only the definition.
    async lockForValues(entityType: CustomAttributeEntityType, codes: string[]): Promise<CustomAttributeDefinition[]> {
      if (codes.length === 0) return [];
      return await db
        .select()
        .from(definitions)
        .where(and(eq(definitions.entityType, entityType), inArray(definitions.code, codes)))
        .orderBy(definitions.code)
        .for("share");
    },

    async lock({ entityType, code }: DefinitionKey) {
      return firstRow(
        await db
          .select()
          .from(definitions)
          .where(and(eq(definitions.entityType, entityType), eq(definitions.code, code)))
          .for("update"),
      );
    },

    async insert(input: CustomAttributeDefinition) {
      try {
        const row = firstRow(await db.insert(definitions).values(input).returning());
        if (!row) throw new Error("Custom Attribute Definition insert returned no row");
        return row;
      } catch (error) {
        const postgresError = extractPostgresError(error);
        if (postgresError?.code === "23505" && postgresError.constraint === CUSTOM_ATTRIBUTE_DEFINITION_CODE_UNIQUE) {
          throw new CustomError("该对象类别已使用此属性编码", {
            code: DirectoryErrorCode.CustomAttributeDefinitionCodeConflict,
            httpStatus: HttpStatusCodes.CONFLICT,
          });
        }
        throw error;
      }
    },

    async update(id: number, patch: DefinitionChanges) {
      return firstRow(await db.update(definitions).set(patch).where(eq(definitions.id, id)).returning());
    },
  };
}

export type CustomAttributeRepository = ReturnType<typeof createCustomAttributeRepository>;
