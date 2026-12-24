import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel/core";
import { z } from "zod";

export const authenticationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reusable") }),
  z.strictObject({ kind: z.literal("required") }),
  z.strictObject({ kind: z.literal("authenticated"), userSessionId: z.uuid() }),
]);

export type ContinuationOptions = { kernel: SessionKernel; clients: ClientSnapshotReader };
export type LoginBrowser = { browserBinding?: string; globalSessionToken?: string };
export type Authentication = z.infer<typeof authenticationSchema>;
export type LoginResume<Saved> = { handle: string; browserBinding: string; saved: Saved; authenticatedUntil?: number };
type CodeIssueResult = "committed" | "invalid" | "login_required";

export interface ContinuationReader<Saved> {
  readContinuation(handle: string, binding: string): Promise<{ saved: Saved; expiresAt: number } | null>;
}

export interface AuthorizationStore<Saved, Code> extends ContinuationReader<Saved> {
  saveCode(record: Code, resume?: LoginResume<Saved>): Promise<CodeIssueResult>;
  saveContinuation(pending: Omit<Saved, "version">, binding: string, ttlSeconds: number): Promise<string>;
  consumeContinuation(handle: string, binding: string, saved: Saved): Promise<boolean>;
}

type AuthenticationRequest = { prompt?: string; maxAge?: number };
type Observation = { observedAt: number; userSession: { userSessionId: string; authTime: number } };

export function initialAuthentication({ prompt, maxAge }: AuthenticationRequest) {
  return prompt?.split(" ").includes("login") || maxAge === 0
    ? { kind: "required" as const }
    : { kind: "reusable" as const };
}

export function authenticationDeadline(maxAge: number | undefined, { userSession }: Observation) {
  return maxAge !== undefined && maxAge > 0 ? userSession.authTime + maxAge * 1000 : undefined;
}

export function isAuthenticationTooOld(maxAge: number | undefined, observation: Observation) {
  const deadline = authenticationDeadline(maxAge, observation);
  return deadline !== undefined && observation.observedAt > deadline;
}

export function authenticationDecision(
  { authentication, authorization }: { authentication: Authentication; authorization: AuthenticationRequest },
  parent: Observation | null,
): "continue" | "login" | "restart" {
  if (authentication.kind === "authenticated" && authentication.userSessionId !== parent?.userSession.userSessionId)
    return "restart";
  if (!parent || authentication.kind === "required" || isAuthenticationTooOld(authorization.maxAge, parent))
    return "login";
  return "continue";
}

export function loginInspection<Saved>(
  record: { saved: Saved; expiresAt: number; client: { clientCode: string; clientName: string } },
  decision: ReturnType<typeof authenticationDecision>,
  parent: Observation | null,
  token?: string,
) {
  const {
    saved,
    expiresAt,
    client: { clientCode, clientName },
  } = record;
  const existingSessionToken = parent && decision === "login" ? token : undefined;
  return {
    saved,
    decision,
    login: { clientCode, clientName, expiresAt, existingSessionToken },
    guard:
      decision === "restart"
        ? null
        : {
            decision,
            clientCode,
            clientName,
            clearGlobalSessionCookie: !parent && Boolean(token),
            ...(existingSessionToken ? { reauth: true } : {}),
          },
  };
}
