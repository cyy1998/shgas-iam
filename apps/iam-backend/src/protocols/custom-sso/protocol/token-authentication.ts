import { createHash } from "node:crypto";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import {
  type ClientSessionObservation,
  type ClientSessionTarget,
  type SessionKernel,
  SessionStorageError,
} from "@backend/identity/session-kernel";
import { type SubjectAccessOperation, SubjectAccessUnavailableError } from "@backend/identity/subject-access";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { z } from "zod";
import { acquireCustomSsoClient } from "../internal/traffic-gate";
import { CustomSsoRequestMismatchError } from "../protocol-validation.error";

export const tokenRecordSchema = z
  .object({
    version: z.literal(2),
    protocol: z.literal("custom_sso"),
    tokenId: z.uuid(),
    clientCode: z.string().min(1).max(256),
    userSessionId: z.uuid(),
    clientSessionId: z.uuid(),
    userSessionInstance: z.uuid(),
    clientSessionInstance: z.uuid(),
    issuedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type CustomSsoTokenRecord = z.infer<typeof tokenRecordSchema>;
export const tokenDigest = (bearer: string) => createHash("sha256").update(bearer).digest("hex");

type ScopedSessions = ReturnType<SessionKernel<SubjectAccessOperation>["forOperation"]>;

export async function resolvePermittedClientSession(
  sessions: ScopedSessions,
  operation: SubjectAccessOperation,
  target: ClientSessionTarget,
) {
  let resolved: Awaited<ReturnType<ScopedSessions["resolveClientSessionForUse"]>>;
  try {
    resolved = await sessions.resolveClientSessionForUse(target);
  } catch (error) {
    if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError();
    throw error;
  }
  if (resolved.status === "corrupt") throw new SubjectAccessUnavailableError();
  if (resolved.status !== "resolved") throw new AuthzUnauthorizedError();
  const root = resolved.value.userSession;
  await operation.acquireForSession({
    principalSessionId: root.userSessionId,
    subjectIdentifier: root.subjectIdentifier,
    subjectContext: root.subjectContext,
  });
  return { observation: resolved.value };
}

export function matchesSessionInstances(
  record: Pick<CustomSsoTokenRecord, "userSessionInstance" | "clientSessionInstance">,
  observation: ClientSessionObservation,
) {
  return (
    record.userSessionInstance === observation.userSession.instance &&
    record.clientSessionInstance === observation.clientSession.instance
  );
}

export interface CustomSsoTokenReader {
  read(bearer: string): Promise<{ record: CustomSsoTokenRecord; remainingSeconds: number } | null>;
}

export async function authenticateCustomSsoToken({
  tokens,
  sessions,
  operation,
  clients,
  bearer,
  clientCode,
}: {
  tokens: CustomSsoTokenReader;
  sessions: ScopedSessions;
  operation: SubjectAccessOperation;
  clients: ClientSnapshotReader;
  bearer: string;
  clientCode: string;
}) {
  const token = await tokens.read(bearer);
  if (!token) throw new AuthzUnauthorizedError();
  const { record } = token;
  if (record.clientCode !== clientCode) {
    throw new CustomSsoRequestMismatchError();
  }
  const { ssoConfig: config } = await acquireCustomSsoClient(clients, clientCode);
  const access = await resolvePermittedClientSession(sessions, operation, {
    userSessionId: record.userSessionId,
    clientSessionId: record.clientSessionId,
    clientId: clientCode,
  });
  if (!matchesSessionInstances(record, access.observation)) throw new AuthzUnauthorizedError();
  return { access, config };
}
