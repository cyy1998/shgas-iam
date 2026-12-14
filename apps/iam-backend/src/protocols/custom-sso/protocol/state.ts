import type { SessionDb } from "@backend/identity/session-kernel/postgres";
import {
  consumeTransientState,
  digest as hash,
  readAuthorizationCode,
  readTransientState,
  saveAuthorizationCode,
  saveTransientState,
} from "@backend/identity/session-kernel/postgres";
import { ContinuationHandleSchema } from "@iam/contracts-auth";
import { CustomSsoStateUnavailableError } from "../authorization.error";
import {
  type CustomSsoCodeRecord,
  codeDigest,
  codeRecordSchema,
  continuationSchema,
  digest,
  type PendingAuthorization,
  parseAuthorizationCode,
  randomHandle,
} from "./continuation";

export {
  type AcceptedAuthorization,
  type CustomSsoCodeRecord,
  codeDigest,
  codeRecordSchema,
  continuationSchema,
  parseAuthorizationCode,
  randomHandle,
} from "./continuation";

export function createCustomSsoState(db: SessionDb) {
  function run<T>(work: Promise<T>) {
    return work.catch(() => {
      throw new CustomSsoStateUnavailableError();
    });
  }
  function key(handle: string, binding: string) {
    return { kind: "custom_sso_cont" as const, handleDigest: hash(handle), browserDigest: hash(binding) };
  }
  return {
    async saveCode(record: CustomSsoCodeRecord) {
      const { codeId, ...payload } = codeRecordSchema.parse(record);
      const { userSessionId, clientSessionId, clientCode } = payload;
      await run(
        saveAuthorizationCode(db, {
          protocol: "custom_sso",
          clientCode: clientCode,
          userSessionId,
          clientSessionId,
          codeDigest: Buffer.from(codeDigest(clientCode, { codeId, userSessionId, clientSessionId }), "hex"),
          payload,
          expiresAt: new Date(payload.expiresAt),
          ttlSeconds: Math.ceil((payload.expiresAt - payload.issuedAt) / 1000),
        }),
      );
    },
    async readCode(clientCode: string, code: string) {
      const identity = parseAuthorizationCode(code);
      if (!identity) return null;
      const expected = codeDigest(clientCode, identity);
      const row = await run(
        readAuthorizationCode(db, { protocol: "custom_sso", clientCode, codeDigest: Buffer.from(expected, "hex") }),
      );
      if (!row) return null;
      const parsed = codeRecordSchema.safeParse({ ...row.payload, codeId: identity.codeId });
      if (!parsed.success || parsed.data.clientCode !== clientCode || codeDigest(clientCode, parsed.data) !== expected)
        throw new CustomSsoStateUnavailableError("corrupt");
      return parsed.data;
    },
    async saveContinuation(input: PendingAuthorization, binding: string, ttlSeconds: number) {
      const handle = randomHandle();
      await run(saveTransientState(db, { ...key(handle, binding), ttlSeconds, payload: input }));
      return handle;
    },
    async readContinuation(handle: string, binding: string) {
      if (!ContinuationHandleSchema.safeParse(handle).success || !binding) return null;
      const row = await run(readTransientState(db, key(handle, binding)));
      if (!row) return null;
      const parsed = continuationSchema.safeParse({
        ...row.payload,
        browserDigest: digest(binding),
        expiresAt: row.expiresAt.getTime(),
      });
      if (!parsed.success) throw new CustomSsoStateUnavailableError("corrupt");
      const { browserDigest, ...value } = parsed.data;
      return value;
    },
    async consumeContinuation(handle: string, binding: string) {
      if (!ContinuationHandleSchema.safeParse(handle).success || !binding) return false;
      return (await run(consumeTransientState(db, key(handle, binding)))) !== null;
    },
  };
}
