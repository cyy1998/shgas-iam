import { PositionStatus } from "@iam/contracts-core";
import { type CustomAttributeValues, CustomAttributeValuesSchema } from "@iam/contracts-core/custom-attributes";
import { sql } from "drizzle-orm";
import { check, integer, jsonb, snakeCase, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { baseColumns } from "../_shared/base-columns";

export const POSITION_CODE_UNIQUE_INDEX = "position_post_code_non_deleted_idx";

export const positions = snakeCase.table(
  "position",
  {
    id: baseColumns.id,
    posCode: varchar("post_code", { length: 64 }).notNull(),
    posName: varchar("post_name", { length: 128 }).notNull(),
    status: integer().$type<PositionStatus>().notNull().default(PositionStatus.Enable),
    description: varchar({ length: 500 }),
    customAttributes: jsonb().$type<CustomAttributeValues>().notNull().default(sql`'{}'::jsonb`),
    isDelete: baseColumns.isDelete,
    createTime: baseColumns.createTime,
    updateTime: baseColumns.updateTime,
  },
  (table) => [
    uniqueIndex(POSITION_CODE_UNIQUE_INDEX).on(table.posCode).where(sql`${table.isDelete} = false`),
    check("position_custom_attributes_object_check", sql`jsonb_typeof(${table.customAttributes}) = 'object'`),
  ],
);

const positionSchemaRefinements = {
  customAttributes: () => CustomAttributeValuesSchema,
  status: () => z.enum(PositionStatus),
};

export const selectPositionSchema = createSelectSchema(positions, positionSchemaRefinements);
export const insertPositionSchema = createInsertSchema(positions, positionSchemaRefinements).omit({
  id: true,
  createTime: true,
  updateTime: true,
  isDelete: true,
});
export const updatePositionSchema = createUpdateSchema(positions, positionSchemaRefinements).omit({
  id: true,
  createTime: true,
  updateTime: true,
  isDelete: true,
});
