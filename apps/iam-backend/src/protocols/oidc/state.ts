import type { SessionDb } from "@backend/identity/session-kernel/postgres";
import { digest as hash, readAuthorizationCode } from "@backend/identity/session-kernel/postgres";
import type { LoginResume } from "../authentication-continuation";
import { matchesCodeBinding, opaqueAuthorizationCode, parseAuthorizationCode } from "../authorization-code";
import { createContinuationStore } from "../continuation-store";
import { OidcStateUnavailableError } from "./errors";
import { codeRecordSchema, continuationSchema, type OidcCodeRecord, type OidcContinuation } from "./wire";

export { digest } from "./wire";

export function createOidcState(db: SessionDb) {
  const { issueCode, ...continuations } = createContinuationStore(
    db,
    "oidc_cont",
    continuationSchema,
    OidcStateUnavailableError,
  );
  function run<T>(work: Promise<T>) {
    return work.catch((cause: unknown) => {
      throw new OidcStateUnavailableError("unknown", { cause });
    });
  }
  return {
    ...continuations,
    async saveCode(record: OidcCodeRecord, resume?: LoginResume<OidcContinuation>) {
      const { codeId, ...payload } = codeRecordSchema.parse(record);
      const { userSessionId, clientSessionId, clientId } = payload;
      return issueCode(
        {
          protocol: "oidc",
          clientCode: clientId,
          userSessionId,
          clientSessionId,
          issuer: payload.issuer,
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
  };
}
