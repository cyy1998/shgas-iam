import { SUBJECT_ACCESS_DISABLED } from "@iam/contracts-core/subject-access";
import type { resolveClientSessionForUse } from "../postgres/sessions";
import type { SessionOrigin } from "../state/model";

type Joined = Extract<Awaited<ReturnType<typeof resolveClientSessionForUse>>, { status: "resolved" }>["value"];
export function userRecord(row: Joined["userSession"]) {
  return {
    ...row,
    createdAt: row.createdAt.getTime(),
    authTime: row.authTime.getTime(),
    expiresAt: row.expiresAt.getTime(),
  };
}
export function clientRecord(row: Joined["clientSession"]) {
  const { clientCode, ...rest } = row;
  return {
    ...rest,
    clientId: clientCode,
    createdAt: row.createdAt.getTime(),
    authorizedAt: row.authorizedAt.getTime(),
    expiresAt: row.expiresAt.getTime(),
  };
}
export type UserSession = ReturnType<typeof userRecord>;
export type ClientSession = ReturnType<typeof clientRecord>;
export type UserSessionAuthentication = {
  userId: number;
  accessVersion: number;
  amr: readonly string[];
  origin?: SessionOrigin;
};

export type SessionResolution<T> =
  | { status: "missing" | "terminated" | "expired" | "user_disabled" | "version_stale" | "mismatch" }
  | { status: "resolved"; value: T };
export type LogoutReason = "oidc_logout" | "custom_sso_logout";
export type SessionRevocationReason =
  | LogoutReason
  | "account_switch"
  | "admin_revoke"
  | "client_deleted"
  | "user_disabled"
  | "user_deleted"
  | "password_reset";

export type RevocationResult = {
  status: "terminated" | "already_terminated" | "unknown";
};

export class SessionStorageError extends Error {
  constructor(
    readonly outcome: "failed" | "unknown",
    options?: ErrorOptions,
  ) {
    super("Session storage operation could not be confirmed", options);
    this.name = "SessionStorageError";
  }
}

export class SessionObservationRequiredError extends Error {
  constructor() {
    super("A matching observation from this factory and active operation is required");
    this.name = "SessionObservationRequiredError";
  }
}

export class SubjectAccessDisabledError extends Error {
  readonly code = SUBJECT_ACCESS_DISABLED;

  constructor(readonly reason: "user_disabled" | "session_generation_stale" | "identity_mismatch" = "user_disabled") {
    super("Subject access is disabled");
    this.name = "SubjectAccessDisabledError";
  }
}
