import { createHash } from "node:crypto";
import type { CodeKey, CodeRow } from "@backend/identity/session-kernel/postgres";
import { verifyPkceS256 } from "@backend/platform/runtime/pkce";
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

export function codeOwner(record: CodeRecord) {
  return record.protocol === "oidc"
    ? { clientCode: record.clientId, issuer: record.issuer }
    : { clientCode: record.clientCode };
}

export function parseCodeRow<Code extends CodeRecord>(
  row: CodeRow,
  codeId: string,
  schema: z.ZodType<Code>,
  key: Pick<CodeKey, "clientCode" | "expectedIssuer">,
): { kind: "valid"; code: Code } | { kind: "corrupt" } | { kind: "mismatch" } {
  const parsed = schema.safeParse({ ...row.payload, codeId });
  if (!parsed.success) return { kind: "corrupt" };
  const code = parsed.data;
  const owner = codeOwner(code);
  if (
    code.protocol !== row.protocol ||
    owner.clientCode !== row.clientCode ||
    owner.clientCode !== key.clientCode ||
    (owner.issuer !== undefined && owner.issuer !== row.issuer) ||
    (key.expectedIssuer !== undefined && owner.issuer !== key.expectedIssuer) ||
    code.userSessionId !== row.userSessionId ||
    code.clientSessionId !== row.clientSessionId ||
    code.issuedAt !== row.issuedAt.getTime() ||
    code.expiresAt !== row.expiresAt.getTime()
  ) {
    return { kind: "mismatch" };
  }
  return { kind: "valid", code };
}

export function matchesCodePkce(challenge: string | undefined, verifier: string | undefined) {
  return challenge === undefined
    ? verifier === undefined
    : verifier !== undefined && verifyPkceS256(verifier, challenge);
}
