import type { SqlSession } from "@backend/platform/db";
import type { SessionDb } from "../session-kernel/postgres";
import { type CodeKey, exchangeAuthorizationCode, saveAccessToken } from "../session-kernel/postgres";
import type { AccessGrant } from "../session-kernel/postgres/access-tokens";
import { issueFamily } from "./postgres-store";

type Grant = {
  access: AccessGrant;
  refresh?: { refreshToken: string; ttlSeconds: number; metadata: Record<string, unknown> };
};

export function createCodeExchange(db: SessionDb, unavailable: () => Error) {
  return function exchange<T>(
    key: CodeKey,
    prepare: (tx: SqlSession, payload: Record<string, unknown>) => Promise<Grant & { deliver: () => Promise<T> }>,
    invalid: () => Error,
  ) {
    let protocolFailure: unknown;
    async function protocolCall<R>(call: () => Promise<R>) {
      try {
        return await call();
      } catch (error) {
        protocolFailure = error;
        throw error;
      }
    }
    return exchangeAuthorizationCode(db, { ...key, consumeOnIssuerMismatch: true }, async (tx, code) => {
      const { access, refresh, deliver } = await protocolCall(() => prepare(tx, code.payload));
      const { clientCode, userSessionId, clientSessionId, protocol } = code;
      const binding = { clientCode, userSessionId, clientSessionId };
      const family = refresh ? await issueFamily(tx, { ...binding, protocol, ...refresh }) : undefined;
      if (family?.kind === "expired") {
        protocolFailure = invalid();
        throw protocolFailure;
      }
      const { tokenDigest } = await saveAccessToken(tx, { ...binding, ...access, refreshFamilyId: family?.familyId });
      return {
        issuedTokenDigest: tokenDigest,
        issuedRefreshFamilyId: family?.familyId,
        value: await protocolCall(deliver),
      };
    }).catch((error: unknown) => {
      throw error === protocolFailure ? error : unavailable();
    });
  };
}
export type CodeExchange = ReturnType<typeof createCodeExchange>;
