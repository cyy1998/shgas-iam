import type { AdminEmploymentAuthorization } from "@backend/surfaces/admin/services/admin-authorization/admin-employment-authorization.type";
import { EmploymentDetailDtoSchema } from "@backend/surfaces/admin/services/employment/employment.schema";
import {
  UserDetailDtoSchema,
  UserDtoSchema,
  UserWecomExternalBindingSchema,
} from "@backend/surfaces/admin/services/user/user.schema";
import type { UserWecomExternalBinding } from "@backend/surfaces/admin/services/user/user.type";
import { EmploymentStatus, userStatusToString } from "@iam/contracts-core";
import type { AdminEmploymentAllowedActions } from "@iam/contracts-directory";
import { AdminEmploymentAllowedActionsSchema, AdminUserAllowedActionsSchema } from "@iam/contracts-directory";
import { z } from "zod";

const resourceOutOfScopeDecision = {
  allowed: false,
  reason: "RESOURCE_OUT_OF_SCOPE",
} as const;

const outOfScopeEmploymentAllowedActions = {
  editDescription: resourceOutOfScopeDecision,
  editPeriod: resourceOutOfScopeDecision,
  pause: resourceOutOfScopeDecision,
  resume: resourceOutOfScopeDecision,
  end: resourceOutOfScopeDecision,
  transfer: resourceOutOfScopeDecision,
  setPrimary: resourceOutOfScopeDecision,
  clearPrimary: resourceOutOfScopeDecision,
} satisfies AdminEmploymentAllowedActions;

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
      const isInScope =
        employmentAuthorization.kind === "full" || employmentAuthorization.organizationIds.includes(employment.orgId);
      return {
        ...employment,
        allowedActions: isInScope
          ? employmentAuthorization.getAllowedActions({
              status: employment.status,
              userStatus: dto.status,
              isPrimary: employment.isPrimary,
            })
          : outOfScopeEmploymentAllowedActions,
        managementPath:
          isInScope && employment.status !== EmploymentStatus.Disable
            ? `/employments?employmentId=${employment.id}`
            : null,
      };
    }),
    statusText: userStatusToString[dto.status],
  });
}
