import { z } from "zod";

export const ADMIN_AUTHORIZATION_REASON_CODES = [
  "ACTION_NOT_GRANTED",
  "RESOURCE_OUT_OF_SCOPE",
  "USER_NOT_HR_MANAGED",
  "USER_HAS_OUT_OF_SCOPE_OPEN_EMPLOYMENT",
  "USER_NOT_ENABLED",
  "USER_DISABLED",
  "RESOURCE_STATE_NOT_ACTIONABLE",
  "INTEGRITY_GUARD_BLOCKED",
  "UNMANAGEABLE_RESPONSIBILITY_BLOCKED",
] as const;

export const ADMIN_MODULE_CODES = [
  "user",
  "organization",
  "organizationResponsibility",
  "position",
  "employment",
  "client",
  "role",
  "delegation",
  "sessionManagement",
  "audit",
  "systemConfig",
] as const;

export const AdminAuthorizationReasonCodeSchema = z.enum(ADMIN_AUTHORIZATION_REASON_CODES);
export const AdminModuleCodeSchema = z.enum(ADMIN_MODULE_CODES);

export const AdminAuthorizationDecisionSchema = z.discriminatedUnion("allowed", [
  z.object({ allowed: z.literal(true), reason: z.null() }).strict(),
  z
    .object({
      allowed: z.literal(false),
      reason: AdminAuthorizationReasonCodeSchema,
    })
    .strict(),
]);

export const AdminCapabilitySummarySchema = z
  .object({
    visibleModules: z.array(AdminModuleCodeSchema),
    collectionActions: z
      .object({
        delegation: z.object({ create: AdminAuthorizationDecisionSchema }).strict(),
        user: z
          .object({
            create: AdminAuthorizationDecisionSchema,
          })
          .strict(),
        employment: z
          .object({
            create: AdminAuthorizationDecisionSchema,
          })
          .strict(),
        organization: z
          .object({
            createRoot: AdminAuthorizationDecisionSchema,
          })
          .strict(),
        organizationResponsibility: z
          .object({
            manageTypes: AdminAuthorizationDecisionSchema,
            create: AdminAuthorizationDecisionSchema,
          })
          .strict(),
        position: z
          .object({
            create: AdminAuthorizationDecisionSchema,
            edit: AdminAuthorizationDecisionSchema,
            changeStatus: AdminAuthorizationDecisionSchema,
            delete: AdminAuthorizationDecisionSchema,
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

export const AdminUserAllowedActionsSchema = z
  .object({
    editProfile: AdminAuthorizationDecisionSchema,
    unlinkWecom: AdminAuthorizationDecisionSchema,
    resetPassword: AdminAuthorizationDecisionSchema,
    changeStatus: AdminAuthorizationDecisionSchema,
    delete: AdminAuthorizationDecisionSchema,
    resign: AdminAuthorizationDecisionSchema,
  })
  .strict();

export const AdminOrganizationAllowedActionsSchema = z
  .object({
    previewDelete: AdminAuthorizationDecisionSchema,
    createChild: AdminAuthorizationDecisionSchema,
    edit: AdminAuthorizationDecisionSchema,
    changeStatus: AdminAuthorizationDecisionSchema,
    delete: AdminAuthorizationDecisionSchema,
  })
  .strict();

export const AdminEmploymentAllowedActionsSchema = z
  .object({
    editDescription: AdminAuthorizationDecisionSchema,
    editPeriod: AdminAuthorizationDecisionSchema,
    pause: AdminAuthorizationDecisionSchema,
    resume: AdminAuthorizationDecisionSchema,
    end: AdminAuthorizationDecisionSchema,
    transfer: AdminAuthorizationDecisionSchema,
    setPrimary: AdminAuthorizationDecisionSchema,
    clearPrimary: AdminAuthorizationDecisionSchema,
  })
  .strict();

export const AdminOrganizationResponsibilityAllowedActionsSchema = z
  .object({
    pause: AdminAuthorizationDecisionSchema,
    resume: AdminAuthorizationDecisionSchema,
    end: AdminAuthorizationDecisionSchema,
  })
  .strict();

export type AdminAuthorizationReasonCode = z.infer<typeof AdminAuthorizationReasonCodeSchema>;
export type AdminAuthorizationDecision = z.infer<typeof AdminAuthorizationDecisionSchema>;
export type AdminModuleCode = z.infer<typeof AdminModuleCodeSchema>;
export type AdminCapabilitySummary = z.infer<typeof AdminCapabilitySummarySchema>;
export type AdminUserAllowedActions = z.infer<typeof AdminUserAllowedActionsSchema>;
export type AdminOrganizationAllowedActions = z.infer<typeof AdminOrganizationAllowedActionsSchema>;
export type AdminEmploymentAllowedActions = z.infer<typeof AdminEmploymentAllowedActionsSchema>;
export type AdminOrganizationResponsibilityAllowedActions = z.infer<
  typeof AdminOrganizationResponsibilityAllowedActionsSchema
>;
