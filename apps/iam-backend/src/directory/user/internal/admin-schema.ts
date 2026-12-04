import {
  UserSchema as SharedUserSchema,
  UserDtoSchema,
  UserMobileWriteSchema,
  UserNameWriteSchema,
  UsernameWriteSchema,
  UserWxIdWriteSchema,
} from "@backend/directory/domain/user";
import { EmploymentDetailDtoSchema } from "@backend/directory/employment/admin-schema";
import { UserStatus, UserType } from "@iam/contracts-core";
import {
  CustomAttributeDefinitionSchema,
  CustomAttributePatchSchema,
  CustomAttributeValuesSchema,
} from "@iam/contracts-core/custom-attributes";
import { z } from "zod";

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
  roles: z.array(z.string()).default([]),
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

export type UserDetailDto = z.infer<typeof UserDetailDtoSchema>;
export type UserWecomExternalBinding = z.infer<typeof UserWecomExternalBindingSchema>;
export type UserPaginationQueryDto = z.infer<typeof UserPaginationQueryDtoSchema>;
export type UserAdminCreateDto = z.infer<typeof UserAdminCreateDtoSchema>;
export type UserUpdateDto = z.infer<typeof UserUpdateDtoSchema>;

export const UserPaginationQueryDtoSchema = z.object({
  conditions: z.object({
    fuzzyConditions: z.object({
      text: z.string().optional(),
    }),
    exactConditions: z.object({
      userTypes: z.array(z.enum(UserType)).optional(),
      usernames: z.array(z.string()).optional(),
      phones: z.array(z.string()).optional(),
      wxIds: z.array(z.string()).optional(),
      names: z.array(z.string()).optional(),
      statuses: z.array(z.enum(UserStatus)).optional(),
    }),
  }),
  pageNum: z.int().positive().default(1),
  pageSize: z.int().positive().default(10),
});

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
    password: z.string().min(8).optional(),
    status: z.enum(UserStatus).optional(),
  });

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
  });
