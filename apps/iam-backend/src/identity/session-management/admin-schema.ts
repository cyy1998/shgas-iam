import { createAdminMutationResultSchema } from "@iam/contracts-directory";
import { z } from "zod";

export const AdminSessionRevokeInputSchema = z.strictObject({
  target: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("session"), principalSessionId: z.uuid() }),
    z.strictObject({ type: z.literal("clientSession"), clientSessionId: z.uuid() }),
    z.strictObject({ type: z.literal("user"), userId: z.int().positive() }),
  ]),
});

export const AdminSessionRecordSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("userSession") }),
  z.strictObject({
    kind: z.literal("clientSession"),
    clientSessionId: z.uuid(),
    clientId: z.string().min(1),
    protocol: z.enum(["oidc", "custom_sso"]),
  }),
]);

export const AdminSessionRevokeResultSchema = createAdminMutationResultSchema(
  z.strictObject({
    scope: z.enum(["session", "user"]),
    currentPrincipalSessionExcluded: z.boolean(),
    sessions: z.strictObject({
      userSessionsTerminated: z.int().nonnegative(),
      clientSessionsTerminated: z.int().nonnegative(),
      excluded: z.int().nonnegative(),
    }),
  }),
).strict();

export const AdminLoginRestrictionReleaseResultSchema = createAdminMutationResultSchema(
  z
    .object({
      failureStateCleared: z.literal(true),
    })
    .strict(),
).strict();

export const AdminSessionAccountStatus = {
  Deleted: "deleted",
  Ended: "ended",
  Normal: "normal",
  Paused: "paused",
  Unknown: "unknown",
} as const;

export type AdminSessionAccountStatusValue = (typeof AdminSessionAccountStatus)[keyof typeof AdminSessionAccountStatus];

export const AdminSessionAuthMethod = {
  Mobile: "mobile",
  Oa: "oa",
  Password: "password",
  Unknown: "unknown",
  Wechat: "wechat",
} as const;

export type AdminSessionAuthMethodValue = (typeof AdminSessionAuthMethod)[keyof typeof AdminSessionAuthMethod];

export const AdminSessionDeviceType = {
  Desktop: "desktop",
  Mobile: "mobile",
  Tablet: "tablet",
  Unknown: "unknown",
} as const;

export type AdminSessionDeviceTypeValue = (typeof AdminSessionDeviceType)[keyof typeof AdminSessionDeviceType];

export const AdminSessionOperatingSystem = {
  Android: "android",
  Ios: "ios",
  Linux: "linux",
  Macos: "macos",
  Unknown: "unknown",
  Windows: "windows",
} as const;

export type AdminSessionOperatingSystemValue =
  (typeof AdminSessionOperatingSystem)[keyof typeof AdminSessionOperatingSystem];

export const AdminSessionBrowser = {
  Chrome: "chrome",
  Edge: "edge",
  Firefox: "firefox",
  Other: "other",
  Safari: "safari",
  Wechat: "wechat",
} as const;

export type AdminSessionBrowserValue = (typeof AdminSessionBrowser)[keyof typeof AdminSessionBrowser];

export interface AdminSessionListInput {
  pageNum: number;
  pageSize: number;
  userId?: number;
  kind?: "userSession" | "clientSession";
  userSessionId?: string;
}

export interface AdminSessionActorContext {
  actorUserId: number;
  principalSessionId: string | null;
}

export type AdminSessionRevokeInput = z.infer<typeof AdminSessionRevokeInputSchema>;
export type AdminSessionRevokeResult = z.infer<typeof AdminSessionRevokeResultSchema>;

export interface AdminSessionOriginSummary {
  ip: string | null;
  deviceType: AdminSessionDeviceTypeValue;
  operatingSystem: AdminSessionOperatingSystemValue;
  browser: AdminSessionBrowserValue;
}

export interface AdminSessionListItem {
  principalSessionId: string;
  record: z.infer<typeof AdminSessionRecordSchema>;
  user: {
    id: number | null;
    subjectId: string;
    username: string | null;
    name: string | null;
    accountStatus: AdminSessionAccountStatusValue;
  };
  authMethods: AdminSessionAuthMethodValue[];
  authTime: number;
  expiresAt: number;
  origin: AdminSessionOriginSummary | null;
  isCurrentSession: boolean;
  isCurrentUser: boolean;
}

export interface AdminSessionListResult {
  result: AdminSessionListItem[];
  total: number;
  pageNum: number;
  pageSize: number;
  pages: number;
}

export const AdminLoginRestrictionCause = {
  TooManyLoginFailures: "too_many_login_failures",
} as const;

export type AdminLoginRestrictionCauseValue =
  (typeof AdminLoginRestrictionCause)[keyof typeof AdminLoginRestrictionCause];

export const AdminLoginRestrictionTriggerMethod = {
  Mobile: "mobile",
  Password: "password",
  Unknown: "unknown",
} as const;

export type AdminLoginRestrictionTriggerMethodValue =
  (typeof AdminLoginRestrictionTriggerMethod)[keyof typeof AdminLoginRestrictionTriggerMethod];

export interface AdminLoginRestrictionListInput {
  pageNum: number;
  pageSize: number;
  userId?: number;
}

export interface AdminLoginRestrictionListItem {
  user: {
    id: number;
    username: string | null;
    name: string | null;
    accountStatus: AdminSessionAccountStatusValue;
  };
  cause: AdminLoginRestrictionCauseValue;
  triggerMethod: AdminLoginRestrictionTriggerMethodValue;
  restrictedUntil: number;
  remainingSeconds: number;
}

export interface AdminLoginRestrictionListResult {
  result: AdminLoginRestrictionListItem[];
  total: number;
  pageNum: number;
  pageSize: number;
  pages: number;
}

export interface AdminLoginRestrictionReleaseInput {
  userId: number;
}

export type AdminLoginRestrictionReleaseResult = z.infer<typeof AdminLoginRestrictionReleaseResultSchema>;
