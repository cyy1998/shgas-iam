import { createPageQuerySchema } from "@admin-api/lib/pagination/schema";
import { z } from "@hono/zod-openapi";
import { UserStatus, UserType } from "@iam/contracts-core";
import {
  CustomAttributeDefinitionSchema,
  CustomAttributePatchSchema,
  CustomAttributeValuesSchema,
} from "@iam/contracts-core/custom-attributes";
import {
  UserSchema as SharedUserSchema,
  UserDtoSchema,
  UserMobileWriteSchema,
  UserNameWriteSchema,
  UsernameWriteSchema,
  UserWxIdWriteSchema,
} from "@iam/domain/user";
import { EmploymentDetailDtoSchema } from "../employment/employment.schema";

export const UserProfileDetailSchema = UserDtoSchema.pick({
  id: true,
  username: true,
  name: true,
  wxId: true,
  mobile: true,
  userType: true,
  orderNum: true,
  status: true,
  isDelete: true,
  createTime: true,
  updateTime: true,
}).extend({
  roles: z
    .array(z.string())
    .default([])
    .openapi({ example: ["tender:default-user"] }),
  employments: z.array(EmploymentDetailDtoSchema).default([]),
  roleNames: z.record(z.string(), z.string()).default({}),
});

export const UserDetailDtoSchema = UserProfileDetailSchema.extend({
  customAttributes: CustomAttributeValuesSchema.optional(),
  customAttributeDefinitions: z.array(CustomAttributeDefinitionSchema).optional(),
});

export const UserWecomExternalBindingSchema = z.object({
  id: z.number().int().positive().max(2_147_483_647),
  maskedOpenId: z.string(),
  createTime: z.date(),
});

export {
  UserCreateDtoSchema,
  UserDtoSchema,
  UserSchema,
} from "@iam/domain/user";

export const UserPaginationQueryDtoSchema = createPageQuerySchema(
  z.object({
    fuzzyConditions: z.object({
      text: z.string().optional().openapi({ example: "138550" }),
    }),
    exactConditions: z.object({
      userTypes: z
        .array(z.enum(UserType))
        .optional()
        .openapi({ example: [UserType.Formal] }),
      usernames: z
        .array(z.string())
        .optional()
        .openapi({ example: ["138550", "136163"] }),
      phones: z
        .array(z.string())
        .optional()
        .openapi({ example: ["17721462865"] }),
      wxIds: z
        .array(z.string())
        .optional()
        .openapi({ example: ["1592677631"] }),
      names: z
        .array(z.string())
        .optional()
        .openapi({ example: ["蔡奕阳"] }),
      statuses: z
        .array(z.enum(UserStatus))
        .optional()
        .openapi({ example: [UserStatus.Enable, UserStatus.Pause] }),
    }),
  }),
).openapi("UserPaginationQueryDto");

export const UserAdminCreateDtoSchema = SharedUserSchema.pick({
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
  })
  .extend({
    username: UsernameWriteSchema,
    name: UserNameWriteSchema,
    customAttributes: CustomAttributePatchSchema.optional(),
    mobile: UserMobileWriteSchema.optional(),
    wxId: UserWxIdWriteSchema.optional(),
    password: z.string().min(8).optional().openapi({
      example: "P@ssw0rd1",
      description: "留空则后端生成随机 8 位密码（需由前端通过单独渠道展示给管理员）",
    }),
    status: z.enum(UserStatus).optional().openapi({ example: UserStatus.Enable }),
  })
  .openapi("UserAdminCreateDto");

export const UserUpdateDtoSchema = SharedUserSchema.partial()
  .pick({
    name: true,
    mobile: true,
    userType: true,
    status: true,
    orderNum: true,
  })
  .extend({
    name: UserNameWriteSchema.optional(),
    customAttributes: CustomAttributePatchSchema.optional(),
    mobile: UserMobileWriteSchema.optional(),
  })
  .openapi("UserUpdateDto");

export const UserStatusUpdateDtoSchema = z
  .object({
    status: z.enum(UserStatus),
  })
  .openapi("UserStatusUpdateDto");
