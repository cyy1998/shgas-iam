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
import { z } from "zod";
import { matchesCodeBinding, opaqueAuthorizationCode } from "../../authorization-code";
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

function run<T>(work: Promise<T>) {
  return work.catch((cause: unknown) => {
    throw new CustomSsoStateUnavailableError("unknown", { cause });
  });
}

type TrustedResumeBinding = { client: string; redirectUrl: string; state?: string };
const trustedResumePayload = z.strictObject({
  version: z.literal(1),
  tokenDigestHex: z.string().regex(/^[a-f0-9]{64}$/u),
});

export function createTrustedSsoResumeStore(db: SessionDb, ttlSeconds = 60) {
  function key(handle: string, { client, redirectUrl, state }: TrustedResumeBinding) {
    return {
      kind: "sso_trusted_resume" as const,
      handleDigest: hash(handle),
      browserDigest: hash(JSON.stringify([client, new URL(redirectUrl).href, state ?? null])),
    };
  }
  return {
    async issue(input: TrustedResumeBinding & { rootToken: string }) {
      const handle = `tr_${randomHandle()}`;
      await run(
        saveTransientState(db, {
          ...key(handle, input),
          ttlSeconds,
          payload: { version: 1, tokenDigestHex: hash(input.rootToken).toString("hex") },
        }),
      );
      return handle;
    },
    async consume(input: TrustedResumeBinding & { handle: string }) {
      if (!/^tr_[A-Za-z0-9_-]{43}$/u.test(input.handle)) return null;
      const row = await run(consumeTransientState(db, key(input.handle, input)));
      if (!row) return null;
      const parsed = trustedResumePayload.safeParse(row.payload);
      return parsed.success ? Buffer.from(parsed.data.tokenDigestHex, "hex") : null;
    },
  };
}

export function createCustomSsoState(db: SessionDb) {
  function key(handle: string, binding: string) {
    return { kind: "custom_sso_cont" as const, handleDigest: hash(handle), browserDigest: hash(binding) };
  }
  return {
    consumeTrustedResume: createTrustedSsoResumeStore(db).consume,
    async saveCode(record: CustomSsoCodeRecord) {
      const { codeId, ...payload } = codeRecordSchema.parse(record);
      const { userSessionId, clientSessionId, clientCode } = payload;
      await run(
        saveAuthorizationCode(db, {
          protocol: "custom_sso",
          clientCode,
          userSessionId,
          clientSessionId,
          codeDigest: hash(opaqueAuthorizationCode(codeId)),
          payload,
          lifetime: { issuedAt: payload.issuedAt, expiresAt: payload.expiresAt },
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
      if (!parsed.success || parsed.data.clientCode !== clientCode || !matchesCodeBinding(identity, parsed.data, row))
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
