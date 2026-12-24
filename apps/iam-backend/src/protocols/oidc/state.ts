import type { SessionDb } from "@backend/identity/session-kernel/postgres";
import {
  commitOidcContinuation,
  digest as hash,
  readAuthorizationCode,
  readTransientState,
  saveAuthorizationCode,
  saveTransientState,
} from "@backend/identity/session-kernel/postgres";
import { matchesCodeBinding, opaqueAuthorizationCode, parseAuthorizationCode } from "../authorization-code";
import { OidcStateUnavailableError } from "./errors";
import {
  codeRecordSchema,
  continuationSchema,
  type OidcCodeRecord,
  type OidcContinuation,
  OidcReturnHandleSchema,
  randomHandle,
} from "./wire";

export { digest } from "./wire";

export function createOidcState(db: SessionDb) {
  function run<T>(work: Promise<T>) {
    return work.catch((cause: unknown) => {
      throw new OidcStateUnavailableError("unknown", { cause });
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
          codeDigest: hash(opaqueAuthorizationCode(codeId)),
          payload,
          lifetime: { issuedAt: payload.issuedAt, expiresAt: payload.expiresAt },
        }),
      );
    },
    async readCode(clientCode: string, code: string) {
      const identity = parseAuthorizationCode(code);
      if (!identity) return null;
      const row = await run(
        readAuthorizationCode(db, { protocol: "oidc", clientCode, codeDigest: identity.codeDigest }),
      );
      if (!row) return null;
      const parsed = codeRecordSchema.safeParse({ ...row.payload, codeId: identity.codeId });
      if (
        !parsed.success ||
        parsed.data.clientId !== clientCode ||
        parsed.data.issuer !== row.issuer ||
        !matchesCodeBinding(parsed.data, row)
      )
        throw new OidcStateUnavailableError("corrupt");
      return parsed.data;
    },
    async saveContinuation(input: Omit<OidcContinuation, "version">, binding: string, ttlSeconds: number) {
      const handle = randomHandle();
      const payload = continuationSchema.parse({ ...input, version: 2 });
      await run(saveTransientState(db, { ...key(handle, binding), ttlSeconds, payload }));
      return handle;
    },
    async readContinuation(handle: string, binding: string) {
      if (!OidcReturnHandleSchema.safeParse(handle).success || !binding) return null;
      const row = await run(readTransientState(db, key(handle, binding)));
      if (row?.payload.version !== 2) return null;
      const parsed = continuationSchema.safeParse(row.payload);
      if (!parsed.success) throw new OidcStateUnavailableError("corrupt");
      return { saved: parsed.data, expiresAt: row.expiresAt.getTime() };
    },
    async consumeContinuation(handle: string, binding: string, saved: OidcContinuation) {
      return run(commitOidcContinuation(db, key(handle, binding), saved, { kind: "consume" }));
    },
    async bindSession(
      handle: string,
      binding: string,
      saved: OidcContinuation,
      userSessionId: string,
      source: SessionDb = db,
    ) {
      if (saved.authentication.kind === "authenticated" && saved.authentication.userSessionId !== userSessionId)
        return false;
      const payload = continuationSchema.parse({ ...saved, authentication: { kind: "authenticated", userSessionId } });
      return run(commitOidcContinuation(source, key(handle, binding), saved, { kind: "bind", payload }));
    },
  };
}
