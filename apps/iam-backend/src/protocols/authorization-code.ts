import { createHash } from "node:crypto";
import type { CodeRow } from "@backend/identity/session-kernel/postgres";
import { ContinuationHandleSchema } from "@iam/contracts-auth";
import { z } from "zod";

export const codeFields = z.object({
  version: z.literal(1),
  codeId: ContinuationHandleSchema,
  userSessionId: z.uuid(),
  clientSessionId: z.uuid(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
});

export type CodeRecord = z.infer<typeof codeFields> &
  ({ protocol: "oidc"; clientId: string; issuer: string } | { protocol: "custom_sso"; clientCode: string });

export function opaqueAuthorizationCode(codeId: string) {
  return `ac_${codeId}`;
}

export function parseAuthorizationCode(code: string): { codeId: string; codeDigest: Buffer } | null {
  if (!/^ac_[A-Za-z0-9_-]{43}$/u.test(code)) return null;
  return { codeId: code.slice(3), codeDigest: createHash("sha256").update(code).digest() };
}

export function matchesCodeBinding(code: CodeRecord, row: CodeRow) {
  return (
    code.userSessionId === row.userSessionId &&
    code.clientSessionId === row.clientSessionId &&
    code.issuedAt === row.issuedAt.getTime() &&
    code.expiresAt === row.expiresAt.getTime()
  );
}
