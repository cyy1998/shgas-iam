import type { AdminEmploymentAuthorization } from "@backend/directory/authorization/admin";
import { EmploymentDetailDtoSchema } from "@backend/directory/employment/admin";
import type { UserWecomExternalBinding } from "@backend/directory/user/admin";
import { UserDetailDtoSchema, UserDtoSchema, UserWecomExternalBindingSchema } from "@backend/directory/user/admin";
import { EmploymentStatus, userStatusToString } from "@iam/contracts-core";
import { AdminEmploymentAllowedActionsSchema, AdminUserAllowedActionsSchema } from "@iam/contracts-directory";
import { z } from "zod";

export const UserVoSchema = UserDtoSchema.clone().extend({
  statusText: z.string(),
});

export function toUserVo(input: unknown) {
  const dto = UserDtoSchema.parse(input);
  return UserVoSchema.parse({
    ...dto,
    statusText: userStatusToString[dto.status],
  });
}

export const UserDetailVoSchema = UserVoSchema.extend({
  roleNames: UserDetailDtoSchema.shape.roleNames,
  customAttributes: UserDetailDtoSchema.shape.customAttributes,
  customAttributeDefinitions: UserDetailDtoSchema.shape.customAttributeDefinitions,

  allowedActions: AdminUserAllowedActionsSchema,
  externalWecomBindings: z.array(UserWecomExternalBindingSchema).optional(),
  employments: z.array(
    EmploymentDetailDtoSchema.extend({
      allowedActions: AdminEmploymentAllowedActionsSchema,
      managementPath: z.string().nullable(),
    }),
  ),

  roles: z.array(z.string()),
});

export function toUserDetailVo(
  input: unknown,
  allowedActions: unknown,
  employmentAuthorization: AdminEmploymentAuthorization,
  externalWecomBindings?: UserWecomExternalBinding[],
) {
  const dto = UserDetailDtoSchema.parse(input);
  return UserDetailVoSchema.parse({
    ...dto,
    allowedActions,
    ...(externalWecomBindings === undefined ? {} : { externalWecomBindings }),
    employments: dto.employments.map((employment) => {
      const isInScope = employmentAuthorization.isOrganizationInScope(employment.orgId);
      return {
        ...employment,
        allowedActions: employmentAuthorization.getAllowedActionsForOrganization(employment.orgId, {
          status: employment.status,
          userStatus: dto.status,
          isPrimary: employment.isPrimary,
        }),
        managementPath:
          isInScope && employment.status !== EmploymentStatus.Disable
            ? `/employments?employmentId=${employment.id}`
            : null,
      };
    }),
    statusText: userStatusToString[dto.status],
  });
}
