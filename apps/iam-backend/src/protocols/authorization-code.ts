import { createHash } from "node:crypto";
import type { CodeRow } from "@backend/identity/session-kernel/postgres";

export function opaqueAuthorizationCode(codeId: string) {
  return `ac_${codeId}`;
}

export function parseAuthorizationCode(code: string): { codeId: string; codeDigest: Buffer } | null {
  if (!/^ac_[A-Za-z0-9_-]{43}$/u.test(code)) return null;
  return { codeId: code.slice(3), codeDigest: createHash("sha256").update(code).digest() };
}

export function matchesCodeBinding(
  code: { userSessionId: string; clientSessionId: string; issuedAt: number; expiresAt: number },
  row: CodeRow,
) {
  return (
    code.userSessionId === row.userSessionId &&
    code.clientSessionId === row.clientSessionId &&
    code.issuedAt === row.issuedAt.getTime() &&
    code.expiresAt === row.expiresAt.getTime()
  );
}
