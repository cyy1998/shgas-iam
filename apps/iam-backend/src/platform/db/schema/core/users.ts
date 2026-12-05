import { UserStatus, UserType } from "@iam/contracts-core";
import { type CustomAttributeValues, CustomAttributeValuesSchema } from "@iam/contracts-core/custom-attributes";
import { sql } from "drizzle-orm";
import { bigint, check, integer, jsonb, snakeCase, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { baseColumns } from "../_shared/base-columns";

export const USER_MOBILE_UNIQUE_INDEX = "user_mobile_phone_non_deleted_idx";
export const USER_WX_ID_UNIQUE_INDEX = "user_wx_id_non_deleted_idx";

export const users = snakeCase.table(
  "user",
  {
    id: baseColumns.id,
    subjectIdentifier: uuid().defaultRandom().notNull().unique("user_oidc_subject_key"),
    accessVersion: bigint({ mode: "number" }).notNull().default(1),
    username: varchar({ length: 64 }).notNull().unique(),
    wxId: varchar("wxId", { length: 255 }),
    name: varchar({ length: 64 }).notNull(),
    password: varchar({ length: 255 }),
    mobile: varchar("mobile_phone", { length: 20 }),
    userType: varchar({ length: 20 }).$type<UserType>().notNull().default(UserType.Formal),
    orderNum: integer().notNull().default(999999),
    status: integer().$type<UserStatus>().notNull().default(UserStatus.Enable),
    customAttributes: jsonb().$type<CustomAttributeValues>().notNull().default(sql`'{}'::jsonb`),
    isDelete: baseColumns.isDelete,
    createTime: baseColumns.createTime,
    updateTime: baseColumns.updateTime,
  },
  (table) => [
    check("user_access_version_positive_check", sql`${table.accessVersion} > 0`),
    check("user_custom_attributes_object_check", sql`jsonb_typeof(${table.customAttributes}) = 'object'`),
    uniqueIndex(USER_MOBILE_UNIQUE_INDEX)
      .on(table.mobile)
      .where(sql`${table.isDelete} = false AND ${table.mobile} IS NOT NULL`),
    uniqueIndex(USER_WX_ID_UNIQUE_INDEX)
      .on(table.wxId)
      .where(sql`${table.isDelete} = false AND ${table.wxId} IS NOT NULL`),
  ],
);

const userSchemaRefinements = {
  accessVersion: () => z.number().int().positive(),
  userType: () => z.enum(UserType),
  status: () => z.enum(UserStatus),
  customAttributes: () => CustomAttributeValuesSchema,
};

export const selectUserSchema = createSelectSchema(users, userSchemaRefinements);
export const insertUserSchema = createInsertSchema(users, userSchemaRefinements).omit({
  id: true,
  subjectIdentifier: true,
  accessVersion: true,
  createTime: true,
  updateTime: true,
  isDelete: true,
});
export const updateUserSchema = createUpdateSchema(users, userSchemaRefinements).omit({
  id: true,
  subjectIdentifier: true,
  accessVersion: true,
  createTime: true,
  updateTime: true,
  isDelete: true,
});

export type User = z.infer<typeof selectUserSchema>;
