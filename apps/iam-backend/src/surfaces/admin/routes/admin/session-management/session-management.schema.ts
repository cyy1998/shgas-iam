import { createPageResultSchema } from "@backend/directory/admin/pagination";
import type {
  AdminLoginRestrictionListResult,
  AdminLoginRestrictionReleaseResult,
  AdminSessionListResult,
  AdminSessionRevokeResult,
} from "@backend/identity/session-management/admin";
import {
  AdminLoginRestrictionCause,
  AdminLoginRestrictionReleaseResultSchema,
  AdminLoginRestrictionTriggerMethod,
  AdminSessionAccountStatus,
  AdminSessionAuthMethod,
  AdminSessionBrowser,
  AdminSessionDeviceType,
  AdminSessionOperatingSystem,
  AdminSessionRecordSchema,
  AdminSessionRevokeInputSchema,
  AdminSessionRevokeResultSchema,
} from "@backend/identity/session-management/admin";
import { z } from "zod";

const sessionManagementPageQuery = {
  pageNum: z.int().positive().default(1),
  pageSize: z.int().positive().max(100).default(20),
};

export const SessionManagementListSessionsInputSchema = z
  .object({
    conditions: z
      .object({
        userId: z.int().positive().optional(),
        kind: z.enum(["userSession", "clientSession"]).optional(),
        userSessionId: z.uuid().optional(),
      })
      .strict()
      .refine((conditions) => conditions.userSessionId === undefined || conditions.kind === "clientSession", {
        message: "userSessionId requires clientSession kind",
        path: ["userSessionId"],
      })
      .default({}),
    ...sessionManagementPageQuery,
  })
  .strict();

export const SessionManagementListLoginRestrictionsInputSchema = z
  .object({
    conditions: z
      .object({
        userId: z.int().positive().optional(),
      })
      .strict()
      .default({}),
    ...sessionManagementPageQuery,
  })
  .strict();

export const SessionManagementSessionVoSchema = z
  .object({
    principalSessionId: z.uuid(),
    record: AdminSessionRecordSchema,
    user: z
      .object({
        id: z.int().positive().nullable(),
        subjectId: z.uuid(),
        username: z.string().nullable(),
        name: z.string().nullable(),
        accountStatus: z.enum(AdminSessionAccountStatus),
      })
      .strict(),
    authMethods: z.array(z.enum(AdminSessionAuthMethod)).min(1),
    authTime: z.int().nonnegative(),
    expiresAt: z.int().nonnegative(),
    origin: z
      .object({
        ip: z.string().nullable(),
        deviceType: z.enum(AdminSessionDeviceType),
        operatingSystem: z.enum(AdminSessionOperatingSystem),
        browser: z.enum(AdminSessionBrowser),
      })
      .strict()
      .nullable(),
    isCurrentSession: z.boolean(),
    isCurrentUser: z.boolean(),
  })
  .strict();

export const SessionManagementSessionListResultVoSchema = createPageResultSchema(
  z.array(SessionManagementSessionVoSchema),
).extend({ allowedActions: z.object({ revoke: z.boolean() }).strict().optional() });

export const SessionManagementLoginRestrictionVoSchema = z
  .object({
    user: z
      .object({
        id: z.int().positive(),
        username: z.string().nullable(),
        name: z.string().nullable(),
        accountStatus: z.enum(AdminSessionAccountStatus),
      })
      .strict(),
    cause: z.enum(AdminLoginRestrictionCause),
    triggerMethod: z.enum(AdminLoginRestrictionTriggerMethod),
    restrictedUntil: z.int().nonnegative(),
    remainingSeconds: z.int().nonnegative(),
  })
  .strict();

export const SessionManagementLoginRestrictionListResultVoSchema = createPageResultSchema(
  z.array(SessionManagementLoginRestrictionVoSchema),
);

export const SessionManagementReleaseLoginRestrictionInputSchema = z
  .object({
    userId: z.int().positive(),
  })
  .strict();

export const SessionManagementReleaseLoginRestrictionResultVoSchema = AdminLoginRestrictionReleaseResultSchema;

export const SessionManagementRevokeSessionsInputSchema = AdminSessionRevokeInputSchema;

export const SessionManagementRevokeSessionsResultVoSchema = AdminSessionRevokeResultSchema;

export function toSessionManagementSessionListResultVo(input: AdminSessionListResult) {
  const result = {
    result: input.result.map((session) => ({
      principalSessionId: session.principalSessionId,
      record: session.record,
      user: {
        id: session.user.id,
        subjectId: session.user.subjectId,
        username: session.user.username,
        name: session.user.name,
        accountStatus: session.user.accountStatus,
      },
      authMethods: [...session.authMethods],
      authTime: session.authTime,
      expiresAt: session.expiresAt,
      origin: session.origin
        ? {
            ip: session.origin.ip,
            deviceType: session.origin.deviceType,
            operatingSystem: session.origin.operatingSystem,
            browser: session.origin.browser,
          }
        : null,
      isCurrentSession: session.isCurrentSession,
      isCurrentUser: session.isCurrentUser,
    })),
    total: input.total,
    pageNum: input.pageNum,
    pageSize: input.pageSize,
    pages: input.pages,
  };
  SessionManagementSessionListResultVoSchema.parse(result);
  return result;
}

export function toSessionManagementLoginRestrictionListResultVo(input: AdminLoginRestrictionListResult) {
  const result = {
    result: input.result.map((restriction) => ({
      user: {
        id: restriction.user.id,
        username: restriction.user.username,
        name: restriction.user.name,
        accountStatus: restriction.user.accountStatus,
      },
      cause: restriction.cause,
      triggerMethod: restriction.triggerMethod,
      restrictedUntil: restriction.restrictedUntil,
      remainingSeconds: restriction.remainingSeconds,
    })),
    total: input.total,
    pageNum: input.pageNum,
    pageSize: input.pageSize,
    pages: input.pages,
  };
  SessionManagementLoginRestrictionListResultVoSchema.parse(result);
  return result;
}

export function toSessionManagementReleaseLoginRestrictionResultVo(input: AdminLoginRestrictionReleaseResult) {
  const result = {
    changed: input.changed,
    result: { failureStateCleared: input.result.failureStateCleared },
  };
  SessionManagementReleaseLoginRestrictionResultVoSchema.parse(result);
  return result;
}

export function toSessionManagementRevokeSessionsResultVo(input: AdminSessionRevokeResult) {
  return SessionManagementRevokeSessionsResultVoSchema.parse({
    changed: input.changed,
    result: input.result,
  });
}
