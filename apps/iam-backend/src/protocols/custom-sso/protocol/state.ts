import type { SessionDb } from "@backend/identity/session-kernel/postgres";
import {
  consumeTransientState,
  digest as hash,
  readAuthorizationCode,
  saveTransientState,
} from "@backend/identity/session-kernel/postgres";
import { z } from "zod";
import type { LoginResume } from "../../authentication-continuation";
import { matchesCodeBinding, opaqueAuthorizationCode, parseAuthorizationCode } from "../../authorization-code";
import { createContinuationStore } from "../../continuation-store";
import { CustomSsoStateUnavailableError } from "../authorization.error";
import {
  type CustomSsoCodeRecord,
  type CustomSsoContinuation,
  codeRecordSchema,
  continuationSchema,
  randomHandle,
} from "./continuation";

export {
  type AcceptedAuthorization,
  type CustomSsoCodeRecord,
  codeRecordSchema,
  continuationSchema,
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
  const { issueCode, ...continuations } = createContinuationStore(
    db,
    "custom_sso_cont",
    continuationSchema,
    CustomSsoStateUnavailableError,
  );
  return {
    consumeTrustedResume: createTrustedSsoResumeStore(db).consume,
    ...continuations,
    async saveCode(record: CustomSsoCodeRecord, resume?: LoginResume<CustomSsoContinuation>) {
      const { codeId, ...payload } = codeRecordSchema.parse(record);
      const { userSessionId, clientSessionId, clientCode } = payload;
      return issueCode(
        {
          protocol: "custom_sso",
          clientCode,
          userSessionId,
          clientSessionId,
          codeDigest: hash(opaqueAuthorizationCode(codeId)),
          payload,
          lifetime: { issuedAt: payload.issuedAt, expiresAt: payload.expiresAt },
        },
        resume,
      );
    },
    async readCode(clientCode: string, code: string) {
      const identity = parseAuthorizationCode(code);
      if (!identity) return null;
      const row = await run(
        readAuthorizationCode(db, { protocol: "custom_sso", clientCode, codeDigest: identity.codeDigest }),
      );
      if (!row) return null;
      const parsed = codeRecordSchema.safeParse({ ...row.payload, codeId: identity.codeId });
      if (!parsed.success || parsed.data.clientCode !== clientCode || !matchesCodeBinding(parsed.data, row))
        throw new CustomSsoStateUnavailableError("corrupt");
      return parsed.data;
    },
  };
}
