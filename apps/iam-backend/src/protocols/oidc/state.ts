import type { SessionDb } from "@backend/identity/session-kernel/postgres";
import {
  consumeTransientState,
  digest as hash,
  readAuthorizationCode,
  readTransientState,
  saveAuthorizationCode,
  saveTransientState,
  updateOidcContinuationCompletion,
} from "@backend/identity/session-kernel/postgres";
import { OidcStateUnavailableError } from "./errors";
import {
  codeDigest,
  codeRecordSchema,
  continuationSchema,
  digest,
  type OidcCodeRecord,
  type OidcContinuation,
  OidcReturnHandleSchema,
  parseOidcCode,
  randomHandle,
} from "./wire";

export { codeDigest, digest, parseOidcCode } from "./wire";

export function createOidcState(db: SessionDb) {
  function run<T>(work: Promise<T>) {
    return work.catch(() => {
      throw new OidcStateUnavailableError();
    });
  }
  function key(handle: string, binding: string) {
    return { kind: "oidc_cont" as const, handleDigest: hash(handle), browserDigest: hash(binding) };
  }
  return {
    async saveCode(record: OidcCodeRecord) {
      const { codeId, ...payload } = codeRecordSchema.parse(record);
      const { userSessionId, clientSessionId, clientId } = payload;
      await run(
        saveAuthorizationCode(db, {
          protocol: "oidc",
          clientCode: clientId,
          userSessionId,
          clientSessionId,
          issuer: payload.issuer,
          codeDigest: Buffer.from(codeDigest(clientId, { codeId, userSessionId, clientSessionId }), "hex"),
          payload,
          expiresAt: new Date(payload.expiresAt),
          ttlSeconds: Math.ceil((payload.expiresAt - payload.issuedAt) / 1000),
        }),
      );
    },
    async readCode(clientCode: string, code: string) {
      const identity = parseOidcCode(code);
      if (!identity) return null;
      const expected = codeDigest(clientCode, identity);
      const row = await run(
        readAuthorizationCode(db, { protocol: "oidc", clientCode, codeDigest: Buffer.from(expected, "hex") }),
      );
      if (!row) return null;
      const parsed = codeRecordSchema.safeParse({ ...row.payload, codeId: identity.codeId });
      if (!parsed.success || parsed.data.clientId !== clientCode || codeDigest(clientCode, parsed.data) !== expected)
        throw new OidcStateUnavailableError("corrupt");
      return parsed.data;
    },
    async saveContinuation(
      input: Omit<OidcContinuation, "version" | "expiresAt" | "browserDigest">,
      binding: string,
      ttlSeconds: number,
    ) {
      const handle = randomHandle();
      await run(
        saveTransientState(db, {
          ...key(handle, binding),
          ttlSeconds,
          payload: input,
          completionDigest: input.completionDigest,
        }),
      );
      return handle;
    },
    async readContinuation(handle: string, binding: string) {
      if (!OidcReturnHandleSchema.safeParse(handle).success || !binding) return null;
      const row = await run(readTransientState(db, key(handle, binding)));
      if (!row) return null;
      const parsed = continuationSchema.safeParse({
        ...row.payload,
        version: 1,
        completionDigest: row.completionDigest,
        browserDigest: digest(binding),
        expiresAt: row.expiresAt.getTime(),
      });
      if (!parsed.success) throw new OidcStateUnavailableError("corrupt");
      return parsed.data;
    },
    async consumeContinuation(handle: string, binding: string) {
      if (!OidcReturnHandleSchema.safeParse(handle).success || !binding) return false;
      return (await run(consumeTransientState(db, key(handle, binding)))) !== null;
    },
    async updateCompletion(
      handle: string,
      binding: string,
      issuer: string,
      proof: Parameters<typeof updateOidcContinuationCompletion>[1]["proof"],
    ) {
      if (!OidcReturnHandleSchema.safeParse(handle).success || !binding) return false;
      return run(updateOidcContinuationCompletion(db, { ...key(handle, binding), issuer, proof }));
    },
  };
}
