import { UserStatus, UserType } from "@iam/contracts-core";
import { z } from "zod";

export const UserSchema = z.object({
  id: z.int().min(-2_147_483_648).max(2_147_483_647),
  subjectIdentifier: z.uuid(),
  username: z.string().max(64),
  wxId: z.string().max(255).nullable(),
  name: z.string().max(64),
  password: z.string().max(255).nullable(),
  mobile: z.string().max(20).nullable(),
  userType: z.enum(UserType),
  orderNum: z.int().min(-2_147_483_648).max(2_147_483_647),
  status: z.enum(UserStatus),
  isDelete: z.boolean(),
  createTime: z.date(),
  updateTime: z.date(),
});

export const UserDtoSchema = UserSchema.pick({
  id: true,
  username: true,
  wxId: true,
  name: true,
  mobile: true,
  userType: true,
  orderNum: true,
  status: true,
  isDelete: true,
  createTime: true,
  updateTime: true,
});

export const PublishedUserLoginProfileSchema = UserSchema.pick({
  username: true,
  name: true,
  mobile: true,
});

export const UsernameWriteSchema = z
  .string()
  .trim()
  .min(1, "用户名不能为空")
  .max(64, "用户名最多64个字符")
  .describe("用户名");

export const UserNameWriteSchema = z
  .string()
  .trim()
  .min(1, "姓名不能为空")
  .max(64, "姓名最多64个字符")
  .describe("姓名");

export function normalizeRegisteredIdentifier(value: string | null): string | null {
  return value?.trim() || null;
}

export const UserMobileWriteSchema = z.string().trim().max(20).nullable().transform(normalizeRegisteredIdentifier);
export const UserWxIdWriteSchema = z.string().trim().max(255).nullable().transform(normalizeRegisteredIdentifier);

export const UserCreateDtoSchema = UserSchema.pick({
  username: true,
  wxId: true,
  name: true,
  password: true,
  mobile: true,
  userType: true,
  orderNum: true,
  status: true,
})
  .partial()
  .required({
    username: true,
    name: true,
    userType: true,
    password: true,
  })
  .extend({
    username: UsernameWriteSchema,
    name: UserNameWriteSchema,
    mobile: UserMobileWriteSchema.optional(),
    wxId: UserWxIdWriteSchema.optional(),
  });

export const OidcAccountDtoSchema = UserSchema.pick({
  id: true,
  subjectIdentifier: true,
  username: true,
  name: true,
  mobile: true,
  status: true,
  isDelete: true,
});
