import { createHash } from "node:crypto";
import type { CodeRow } from "@backend/identity/session-kernel/postgres";
import { ContinuationHandleSchema } from "@iam/contracts-auth";
import { z } from "zod";

export type ParsedAuthorizationCode =
  | { kind: "opaque"; code: string; codeId: string }
  | { kind: "legacy"; codeId: string; userSessionId: string; clientSessionId: string };

const legacyCodeSchema = z.tuple([ContinuationHandleSchema, z.uuid(), z.uuid()]);

export function opaqueAuthorizationCode(codeId: string) {
  return `ac_${codeId}`;
}

export function parseAuthorizationCode(code: string): ParsedAuthorizationCode | null {
  if (/^ac_[A-Za-z0-9_-]{43}$/u.test(code)) return { kind: "opaque", code, codeId: code.slice(3) };
  if (code.length > 200) return null;
  const parsed = legacyCodeSchema.safeParse(code.split("."));
  if (!parsed.success) return null;
  const [codeId, userSessionId, clientSessionId] = parsed.data;
  return { kind: "legacy", codeId, userSessionId, clientSessionId };
}

export function codeDigest(clientId: string, code: ParsedAuthorizationCode) {
  const value =
    code.kind === "opaque"
      ? code.code
      : JSON.stringify([clientId, code.userSessionId, code.clientSessionId, code.codeId]);
  return createHash("sha256").update(value).digest("hex");
}

export function matchesCodeBinding(
  identity: ParsedAuthorizationCode,
  code: { userSessionId: string; clientSessionId: string; issuedAt: number; expiresAt: number },
  row: CodeRow,
) {
  return (
    code.userSessionId === row.userSessionId &&
    code.clientSessionId === row.clientSessionId &&
    code.issuedAt === row.issuedAt.getTime() &&
    code.expiresAt === row.expiresAt.getTime() &&
    (identity.kind === "opaque" ||
      (identity.userSessionId === row.userSessionId && identity.clientSessionId === row.clientSessionId))
  );
}
