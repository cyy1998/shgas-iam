import { randomBytes } from "node:crypto";
import {
  type AuthorizationCodeInput,
  commitLoginContinuation,
  digest,
  type LoginContinuationKind,
  readTransientState,
  type SessionDb,
  saveAuthorizationCode,
  saveTransientState,
} from "@backend/identity/session-kernel/postgres";
import { ContinuationHandleSchema } from "@iam/contracts-auth";
import type { z } from "zod";
import type { Authentication, LoginResume } from "./authentication-continuation";

export function createContinuationStore<Saved extends { version: 2; authentication: Authentication }>(
  db: SessionDb,
  kind: LoginContinuationKind,
  schema: z.ZodType<Saved>,
  StateError: new (outcome: "unknown" | "corrupt", options?: ErrorOptions) => Error,
) {
  function run<T>(work: Promise<T>) {
    return work.catch((cause: unknown) => {
      throw new StateError("unknown", { cause });
    });
  }
  function key(handle: string, binding: string) {
    return { kind, handleDigest: digest(handle), browserDigest: digest(binding) };
  }
  return {
    async saveContinuation(input: Omit<Saved, "version">, binding: string, ttlSeconds: number) {
      const handle = randomBytes(32).toString("base64url");
      const payload = schema.parse({ ...input, version: 2 });
      await run(saveTransientState(db, { ...key(handle, binding), ttlSeconds, payload }));
      return handle;
    },
    async readContinuation(handle: string, binding: string) {
      if (!ContinuationHandleSchema.safeParse(handle).success || !binding) return null;
      const row = await run(readTransientState(db, key(handle, binding)));
      if (row?.payload.version !== 2 || !row.payload.authentication) return null;
      const parsed = schema.safeParse(row.payload);
      if (!parsed.success) throw new StateError("corrupt");
      return { saved: parsed.data, expiresAt: row.expiresAt.getTime() };
    },
    async issueCode(code: AuthorizationCodeInput, resume?: LoginResume<Saved>) {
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
      const payload = schema.parse({ ...saved, authentication: { kind: "authenticated", userSessionId } });
      const result = await run(commitLoginContinuation(source, key(handle, binding), saved, { kind: "bind", payload }));
      return result === "committed";
    },
  };
}
