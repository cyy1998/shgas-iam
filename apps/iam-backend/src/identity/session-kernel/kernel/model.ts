import { z } from "zod";
import type { resolveClientSessionForUse } from "../postgres";
import type { SessionOrigin } from "../state/model";

type Joined = NonNullable<Awaited<ReturnType<typeof resolveClientSessionForUse>>>;
export function userRecord(row: Joined["userSession"]) {
  return {
    ...row,
    instance: row.userSessionId,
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
    instance: row.clientSessionId,
    createdAt: row.createdAt.getTime(),
    authorizedAt: row.authorizedAt.getTime(),
    expiresAt: row.expiresAt.getTime(),
  };
}
export type UserSession = ReturnType<typeof userRecord>;
export type ClientSession = ReturnType<typeof clientRecord>;
export type SessionRecord = UserSession | ClientSession;
export type UserSessionAuthentication = {
  userId: number;
  accessVersion: number;
  amr: readonly string[];
  origin?: SessionOrigin;
};

const id = z.uuid();
export const targetSchema = z
  .object({
    kind: z.enum(["userSession", "clientSession"]),
    id,
    instance: id,
    userSessionId: id,
    subjectIdentifier: id,
    clientId: z.string().min(1).max(256).optional(),
  })
  .strict();
export type CapturedSession = z.infer<typeof targetSchema>;

export function captureIdentity(record: SessionRecord): CapturedSession {
  return {
    kind: record.kind,
    id: record.kind === "userSession" ? record.userSessionId : record.clientSessionId,
    instance: record.instance,
    userSessionId: record.userSessionId,
    subjectIdentifier: record.subjectIdentifier,
    ...(record.kind === "clientSession" ? { clientId: record.clientId } : {}),
  };
}

export type SessionResolution<T> =
  | { status: "missing" | "terminated" | "expired" | "user_disabled" | "version_stale" }
  | { status: "resolved"; value: T };
export type RevocationResult = {
  target: CapturedSession;
  status: "terminated" | "already_terminated" | "missing" | "expired" | "excluded" | "replaced" | "failed" | "unknown";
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
