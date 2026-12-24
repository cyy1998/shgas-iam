import type { Database, SqlSession } from "@backend/platform/db";
import { authorizationCodes as codes, protocolTransientStates as states } from "@backend/platform/db/schema/public";
import { and, eq, gt, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { revokeAccessTokenByDigest } from "./access-tokens";
import { revokeFamily } from "./revocation";
import type { ClientBinding, Protocol } from "./sessions";
import { deadline, type GrantLifetime, grantTimes, inTransaction, type SessionDb } from "./shared";

export type CodeKey = { protocol: Protocol; clientCode: string; codeDigest: Buffer; expectedIssuer?: string };
export type CodeRow = typeof codes.$inferSelect;
type StoredPayload = { payload: Record<string, unknown>; ttlSeconds: number };

export type AuthorizationCodeInput = ClientBinding &
  GrantLifetime & {
    payload: Record<string, unknown>;
    codeDigest: Buffer;
    protocol: Protocol;
    issuer?: string;
  };

export async function saveAuthorizationCode(db: SessionDb, input: AuthorizationCodeInput) {
  const { ttlSeconds, lifetime, ...code } = input;
  await db.insert(codes).values({ ...code, ...grantTimes(input) });
}

function liveCode(input: CodeKey) {
  return and(
    eq(codes.codeDigest, input.codeDigest),
    eq(codes.protocol, input.protocol),
    eq(codes.clientCode, input.clientCode),
    input.expectedIssuer === undefined ? undefined : eq(codes.issuer, input.expectedIssuer),
    lte(codes.issuedAt, sql`now()`),
    gt(codes.expiresAt, sql`now()`),
  );
}

export async function readAuthorizationCode(db: SessionDb, input: CodeKey) {
  const [row] = await db
    .select()
    .from(codes)
    .where(and(liveCode(input), isNull(codes.consumedAt)));
  return row ?? null;
}

export async function exchangeAuthorizationCode<T>(
  db: Database,
  input: CodeKey,
  issueFn: (
    tx: SqlSession,
    code: CodeRow,
  ) => Promise<{
    issuedTokenDigest: Buffer;
    issuedRefreshFamilyId?: string;
    value: T;
  }>,
) {
  return db.transaction(async (tx) => {
    const [code] = await tx
      .update(codes)
      .set({ consumedAt: sql`now()` })
      // The first presentation consumes the code. Only the original issuer can revoke on replay.
      .where(and(liveCode({ ...input, expectedIssuer: undefined }), isNull(codes.consumedAt)))
      .returning();
    if (!code) {
      const [used] = await tx
        .select({ issuedTokenDigest: codes.issuedTokenDigest, issuedRefreshFamilyId: codes.issuedRefreshFamilyId })
        .from(codes)
        .where(and(liveCode(input), isNotNull(codes.consumedAt)));
      if (!used) return { kind: "missing" } as const;
      const revoked = await revokeCodeCredentials(tx, used, input.expectedIssuer);
      return { kind: "replayed", ...used, ...revoked } as const;
    }
    if (input.expectedIssuer !== undefined && code.issuer !== input.expectedIssuer)
      return { kind: "issuer_mismatch" } as const;
    // The driver owns this savepoint so a SQL error does not poison the outer transaction.
    try {
      return await tx.transaction(async (exchange) => {
        const { issuedTokenDigest, issuedRefreshFamilyId, value } = await issueFn(exchange, code);
        await exchange
          .update(codes)
          .set({ issuedTokenDigest, issuedRefreshFamilyId })
          .where(eq(codes.codeDigest, code.codeDigest));
        return {
          kind: "issued",
          value,
          issuedTokenDigest,
          issuedRefreshFamilyId: issuedRefreshFamilyId ?? null,
        } as const;
      });
    } catch (error) {
      return { kind: "failed", error } as const;
    }
  });
}

export function revokeCodeCredentials(
  db: SessionDb,
  issued: Pick<CodeRow, "issuedTokenDigest" | "issuedRefreshFamilyId">,
  expectedIssuer?: string,
) {
  return inTransaction(db, async (tx) => {
    const familyRevoked = issued.issuedRefreshFamilyId ? await revokeFamily(tx, issued.issuedRefreshFamilyId) : false;
    const tokenRevoked = issued.issuedTokenDigest
      ? await revokeAccessTokenByDigest(tx, issued.issuedTokenDigest, expectedIssuer)
      : false;
    return { familyRevoked, tokenRevoked };
  });
}

export type LoginContinuationKind = "oidc_cont" | "custom_sso_cont";

type StateKey = { handleDigest: Buffer; browserDigest: Buffer } & (
  | { kind: "oidc_logout"; csrfDigest: Buffer }
  | { kind: LoginContinuationKind | "sso_trusted_resume"; csrfDigest?: never }
);

export async function saveTransientState(db: SessionDb, input: StateKey & StoredPayload) {
  const { ttlSeconds, ...state } = input;
  await db.insert(states).values({ ...state, expiresAt: deadline(ttlSeconds) });
}

function boundState(input: StateKey) {
  return and(
    eq(states.kind, input.kind),
    eq(states.handleDigest, input.handleDigest),
    eq(states.browserDigest, input.browserDigest),
    input.kind === "oidc_logout" ? eq(states.csrfDigest, input.csrfDigest) : undefined,
    gt(
      states.expiresAt,
      input.kind === "oidc_cont" || input.kind === "custom_sso_cont" ? sql`clock_timestamp()` : sql`now()`,
    ),
  );
}

export async function readTransientState(db: SessionDb, input: StateKey) {
  const [row] = await db.select().from(states).where(boundState(input));
  return row ?? null;
}

export async function consumeTransientState(
  db: SessionDb,
  input: StateKey & { kind: "oidc_logout" | "sso_trusted_resume" },
) {
  const [row] = await db.delete(states).where(boundState(input)).returning();
  return row ?? null;
}

export function commitLoginContinuation(
  db: SessionDb,
  key: StateKey & { kind: LoginContinuationKind },
  expected: StoredPayload["payload"],
  change:
    | { kind: "consume" }
    | { kind: "issue"; code: AuthorizationCodeInput; authenticatedUntil?: number }
    | { kind: "bind"; payload: StoredPayload["payload"] },
) {
  return inTransaction(db, async (tx) => {
    const where = and(boundState(key), eq(states.payload, expected));
    const [locked] = await tx.select({ kind: states.kind }).from(states).where(where).for("update");
    if (!locked) return "invalid" as const;
    const mutation = change.kind === "bind" ? tx.update(states).set({ payload: change.payload }) : tx.delete(states);
    const authenticatedUntil = change.kind === "issue" ? change.authenticatedUntil : undefined;
    const fresh =
      authenticatedUntil === undefined
        ? undefined
        : sql`floor(extract(epoch from clock_timestamp()) * 1000) <= ${authenticatedUntil}`;
    const result = await mutation.where(and(boundState(key), fresh));
    if (result.count !== 1) {
      if (fresh && (await readTransientState(tx, key))) return "login_required" as const;
      return "invalid" as const;
    }
    if (change.kind === "issue") await saveAuthorizationCode(tx, change.code);
    return "committed" as const;
  });
}
