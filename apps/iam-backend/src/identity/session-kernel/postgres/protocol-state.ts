import type { DbTransaction, SqlSession } from "@backend/platform/db";
import { authorizationCodes as codes, protocolTransientStates as states } from "@backend/platform/db/schema/public";
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { revokeAccessTokenByDigest } from "./access-tokens";
import { revokeFamily } from "./revocation";
import type { ClientBinding, Protocol } from "./sessions";
import { deadline, inTransaction, type SessionDb } from "./shared";

export type CodeKey = { protocol: Protocol; clientCode: string; codeDigest: Buffer; expectedIssuer?: string };
export type CodeRow = typeof codes.$inferSelect;
type StoredPayload = { payload: Record<string, unknown>; ttlSeconds: number };

export async function saveAuthorizationCode(
  db: SessionDb,
  input: ClientBinding &
    StoredPayload & {
      codeDigest: Buffer;
      protocol: Protocol;
      issuer?: string;
      expiresAt?: Date;
    },
) {
  const { ttlSeconds, ...code } = input;
  await db.insert(codes).values({ ...code, expiresAt: code.expiresAt ?? deadline(ttlSeconds) });
}

function liveCode(input: CodeKey) {
  return and(
    eq(codes.codeDigest, input.codeDigest),
    eq(codes.protocol, input.protocol),
    eq(codes.clientCode, input.clientCode),
    input.expectedIssuer === undefined ? undefined : eq(codes.issuer, input.expectedIssuer),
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

function supportsSavepoints(tx: SqlSession): tx is DbTransaction {
  return "transaction" in tx && typeof tx.transaction === "function";
}

export async function exchangeAuthorizationCode<T>(
  db: SessionDb,
  input: CodeKey & { consumeOnIssuerMismatch?: boolean },
  issueFn: (
    tx: SqlSession,
    code: CodeRow,
  ) => Promise<{
    issuedTokenDigest: Buffer;
    issuedRefreshFamilyId?: string;
    value: T;
  }>,
) {
  const result = await inTransaction(db, async (tx) => {
    const [code] = await tx
      .update(codes)
      .set({ consumedAt: sql`now()` })
      // OIDC consumes a first wrong-issuer presentation. Replay still requires the original issuer.
      .where(
        and(
          liveCode(input.consumeOnIssuerMismatch ? { ...input, expectedIssuer: undefined } : input),
          isNull(codes.consumedAt),
        ),
      )
      .returning();
    if (!code) {
      const [used] = await tx
        .select({ issuedTokenDigest: codes.issuedTokenDigest, issuedRefreshFamilyId: codes.issuedRefreshFamilyId })
        .from(codes)
        .where(and(liveCode(input), isNotNull(codes.consumedAt)));
      if (!used) return { kind: "missing" } as const;
      const familyRevoked = used.issuedRefreshFamilyId ? await revokeFamily(tx, used.issuedRefreshFamilyId) : false;
      const tokenRevoked = used.issuedTokenDigest
        ? await revokeAccessTokenByDigest(tx, used.issuedTokenDigest, input.expectedIssuer)
        : false;
      return { kind: "replayed", ...used, familyRevoked, tokenRevoked } as const;
    }
    if (input.expectedIssuer !== undefined && code.issuer !== input.expectedIssuer)
      return { kind: "issuer_mismatch" } as const;
    if (!supportsSavepoints(tx)) throw new Error("Code exchange requires a PostgreSQL transaction");
    // The driver owns this savepoint so a SQL error does not poison the outer transaction.
    try {
      return await tx.transaction(async (exchange) => {
        const { issuedTokenDigest, issuedRefreshFamilyId, value } = await issueFn(exchange, code);
        await exchange
          .update(codes)
          .set({ issuedTokenDigest, issuedRefreshFamilyId })
          .where(eq(codes.codeDigest, code.codeDigest));
        return { kind: "issued", value } as const;
      });
    } catch (error) {
      return { kind: "failed", error } as const;
    }
  });
  // Commit consumption before propagating a failed issuance to the protocol.
  if (result.kind === "failed") throw result.error;
  return result;
}

type StateKey = { handleDigest: Buffer; browserDigest: Buffer } & (
  | { kind: "oidc_logout"; csrfDigest: Buffer }
  | { kind: "oidc_cont" | "custom_sso_cont"; csrfDigest?: never }
);
type Proof = { kind: "guard" | "qr"; digest: string } | { kind: "existing" };

export async function saveTransientState(
  db: SessionDb,
  input: StateKey & StoredPayload & { completionDigest?: string | null },
) {
  const { ttlSeconds, ...state } = input;
  await db.insert(states).values({ ...state, expiresAt: deadline(ttlSeconds) });
}

function boundState(input: StateKey) {
  return and(
    eq(states.kind, input.kind),
    eq(states.handleDigest, input.handleDigest),
    eq(states.browserDigest, input.browserDigest),
    input.kind === "oidc_logout" ? eq(states.csrfDigest, input.csrfDigest) : undefined,
    gt(states.expiresAt, sql`now()`),
  );
}

export async function readTransientState(db: SessionDb, input: StateKey) {
  const [row] = await db.select().from(states).where(boundState(input));
  return row ?? null;
}

export async function consumeTransientState(db: SessionDb, input: StateKey) {
  const [row] = await db.delete(states).where(boundState(input)).returning();
  return row ?? null;
}

const hex = /^[a-f0-9]{64}$/u;
function nextCompletion(current: string | null, reauthFrom: unknown, proof: Proof) {
  let root = "",
    guard = "";
  if (current !== null) {
    const qr = /^qr:([a-f0-9]{64}):([a-f0-9]{64}|)$/u.exec(current);
    if (qr) [, root = "", guard = ""] = qr;
    else if (hex.test(current)) guard = current;
    else throw new Error("Invalid OIDC completion digest");
  }
  if (proof.kind !== "existing" && !hex.test(proof.digest)) throw new Error("Invalid OIDC proof digest");
  if (proof.kind === "qr") root = proof.digest;
  else if (proof.kind === "guard") guard = proof.digest;
  else if (!reauthFrom) guard = "";
  return root ? `qr:${root}:${guard}` : guard || null;
}

export function updateOidcContinuationCompletion(
  db: SessionDb,
  input: {
    handleDigest: Buffer;
    browserDigest: Buffer;
    issuer: string;
    proof: Proof;
  },
) {
  const where = and(
    boundState({ ...input, kind: "oidc_cont" }),
    sql`${states.payload} #>> '{authorization,issuer}' = ${input.issuer}`,
  );
  return inTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ current: states.completionDigest, reauthFrom: sql<unknown>`${states.payload}->'reauthFrom'` })
      .from(states)
      .where(where)
      .for("update");
    if (!row) return false;
    const completionDigest = nextCompletion(row.current, row.reauthFrom, input.proof);
    await tx.update(states).set({ completionDigest }).where(where);
    return true;
  });
}
