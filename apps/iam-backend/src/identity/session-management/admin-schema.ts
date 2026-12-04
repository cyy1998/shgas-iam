import { type CapturedSession, CapturedSessionSchema } from "@backend/identity/session-kernel";
import { createAdminMutationResultSchema } from "@iam/contracts-directory";
import { z } from "zod";

export const SessionEffectSchema = z
  .object({
    userSessionsTerminated: z.int().nonnegative(),
    clientSessionsTerminated: z.int().nonnegative(),
    excluded: z.int().nonnegative(),
    failed: z.int().nonnegative(),
    unknown: z.int().nonnegative(),
  })
  .strict();

const SessionRevokeSchema = z
  .object({
    scope: z.enum(["session", "user"]),
    generation: z.literal("unified"),
    sessions: SessionEffectSchema,
    currentPrincipalSessionExcluded: z.boolean(),
    batch: z
      .object({
        results: z.array(
          z
            .object({
              target: CapturedSessionSchema,
              status: z.enum([
                "terminated",
                "already_terminated",
                "missing",
                "expired",
                "excluded",
                "replaced",
                "failed",
                "unknown",
              ]),
            })
            .strict(),
        ),
        unfinished: z.array(CapturedSessionSchema),
      })
      .strict()
      .optional(),
    artifactCleanup: z
      .object({
        attempted: z.int().nonnegative(),
        succeeded: z.int().nonnegative(),
        failed: z.int().nonnegative(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const AdminSessionRevokeResultSchema = createAdminMutationResultSchema(SessionRevokeSchema).strict();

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

export interface AdminSessionRevokeInput {
  target:
    | { type: "captured"; targets: CapturedSession[] }
    | {
        type: "session";
        principalSessionId: string;
      }
    | {
        type: "user";
        userId: number;
      };
}

export type AdminSessionRevokeResult = z.infer<typeof AdminSessionRevokeResultSchema>;

export interface AdminSessionOriginSummary {
  ip: string | null;
  deviceType: AdminSessionDeviceTypeValue;
  operatingSystem: AdminSessionOperatingSystemValue;
  browser: AdminSessionBrowserValue;
}

export interface AdminSessionListItem {
  principalSessionId: string;
  record?: {
    kind: "userSession" | "clientSession";
    identity: CapturedSession;
    clientId?: string;
    protocol?: "oidc" | "custom_sso";
  };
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
