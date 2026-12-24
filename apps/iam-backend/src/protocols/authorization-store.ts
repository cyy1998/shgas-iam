import { randomBytes } from "node:crypto";
import {
  type AuthorizationCodeInput,
  commitLoginContinuation,
  digest,
  readAuthorizationCode,
  readTransientState,
  type SessionDb,
  saveAuthorizationCode,
  saveTransientState,
} from "@backend/identity/session-kernel/postgres";
import { ContinuationHandleSchema } from "@iam/contracts-auth";
import type { z } from "zod";
import type { Authentication, LoginResume } from "./authentication-continuation";
import {
  type CodeRecord,
  matchesCodeBinding,
  opaqueAuthorizationCode,
  parseAuthorizationCode,
} from "./authorization-code";

function codeOwner(record: CodeRecord) {
  return record.protocol === "oidc"
    ? { clientCode: record.clientId, issuer: record.issuer }
    : { clientCode: record.clientCode };
}

export function createAuthorizationStore<
  Saved extends { version: 2; authentication: Authentication },
  Code extends CodeRecord,
>(
  db: SessionDb,
  protocol: Code["protocol"],
  continuationSchema: z.ZodType<Saved>,
  codeRecordSchema: z.ZodType<Code>,
  StateError: new (outcome: "unknown" | "corrupt", options?: ErrorOptions) => Error,
) {
  function run<T>(work: Promise<T>) {
    return work.catch((cause: unknown) => {
      throw new StateError("unknown", { cause });
    });
  }
  function key(handle: string, binding: string) {
    return { kind: `${protocol}_cont` as const, handleDigest: digest(handle), browserDigest: digest(binding) };
  }
  return {
    async saveContinuation(input: Omit<Saved, "version">, binding: string, ttlSeconds: number) {
      const handle = randomBytes(32).toString("base64url");
      const payload = continuationSchema.parse({ ...input, version: 2 });
      await run(saveTransientState(db, { ...key(handle, binding), ttlSeconds, payload }));
      return handle;
    },
    async readContinuation(handle: string, binding: string) {
      if (!ContinuationHandleSchema.safeParse(handle).success || !binding) return null;
      const row = await run(readTransientState(db, key(handle, binding)));
      if (row?.payload.version !== 2 || !row.payload.authentication) return null;
      const parsed = continuationSchema.safeParse(row.payload);
      if (!parsed.success) throw new StateError("corrupt");
      return { saved: parsed.data, expiresAt: row.expiresAt.getTime() };
    },
    async readCode(clientCode: string, code: string) {
      const identity = parseAuthorizationCode(code);
      if (!identity) return null;
      const row = await run(readAuthorizationCode(db, { protocol, clientCode, codeDigest: identity.codeDigest }));
      if (!row) return null;
      const parsed = codeRecordSchema.safeParse({ ...row.payload, codeId: identity.codeId });
      if (!parsed.success || !matchesCodeBinding(parsed.data, row)) throw new StateError("corrupt");
      const owner = codeOwner(parsed.data);
      if (owner.clientCode !== clientCode || (owner.issuer !== undefined && owner.issuer !== row.issuer))
        throw new StateError("corrupt");
      return parsed.data;
    },
    async saveCode(record: Code, resume?: LoginResume<Saved>) {
      const parsed = codeRecordSchema.parse(record);
      const { codeId, ...payload } = parsed;
      const code: AuthorizationCodeInput = {
        protocol,
        ...codeOwner(parsed),
        userSessionId: parsed.userSessionId,
        clientSessionId: parsed.clientSessionId,
        codeDigest: digest(opaqueAuthorizationCode(codeId)),
        payload,
        lifetime: { issuedAt: parsed.issuedAt, expiresAt: parsed.expiresAt },
      };
      if (!resume) {
        await run(saveAuthorizationCode(db, code));
        return "committed" as const;
      }
      const { handle, browserBinding, saved, authenticatedUntil } = resume;
      return run(
        commitLoginContinuation(db, key(handle, browserBinding), saved, { kind: "issue", code, authenticatedUntil }),
      );
    },
    async consumeContinuation(handle: string, binding: string, saved: Saved) {
      const result = await run(commitLoginContinuation(db, key(handle, binding), saved, { kind: "consume" }));
      return result === "committed";
    },
    async bindSession(handle: string, binding: string, saved: Saved, userSessionId: string, source: SessionDb = db) {
      if (saved.authentication.kind === "authenticated" && saved.authentication.userSessionId !== userSessionId)
        return false;
      const payload = continuationSchema.parse({ ...saved, authentication: { kind: "authenticated", userSessionId } });
      const result = await run(commitLoginContinuation(source, key(handle, binding), saved, { kind: "bind", payload }));
      return result === "committed";
    },
  };
}
