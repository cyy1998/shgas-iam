import { randomUUID } from "node:crypto";
import type { SqlSession } from "@backend/platform/db";
import {
  accessTokens,
  refreshTokenFamilies as family,
  refreshTokens as token,
  userSessions,
} from "@backend/platform/db/schema/public";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import { type AccessGrant, saveAccessToken } from "../session-kernel/postgres/access-tokens";
import { noGrace, revokeFamily } from "../session-kernel/postgres/revocation";
import {
  type ClientBinding,
  clientDeadline,
  extendLockedClient,
  lockClient,
  type Protocol,
} from "../session-kernel/postgres/sessions";
import { deadline, digest, inTransaction, type SessionDb } from "../session-kernel/postgres/shared";
import { sealGrace, unsealGrace } from "./grace-cipher";

export { revokeFamily };

export class CorruptGracePayloadError extends Error {
  constructor(cause: unknown) {
    super("Invalid refresh grace payload", { cause });
  }
}

function insertGeneration(tx: SqlSession, id: string, generation: number, tokenDigest: Buffer, clientCode: string) {
  return tx.insert(token).values({
    familyId: id,
    generation,
    tokenDigest,
    clientCode,
    expiresAt: sql`(select ${family.expiresAt} from ${family} where ${family.id}=${id})`,
  });
}

type FamilyGrant = ClientBinding & {
  familyId?: string;
  protocol: Protocol;
  refreshToken: string;
  ttlSeconds: number;
  metadata?: Record<string, unknown>;
};

export function issueFamily(db: SessionDb, input: FamilyGrant) {
  return inTransaction(db, async (tx) => {
    if (!(await lockClient(tx, input, "share"))) return { kind: "expired" } as const;
    return issueLockedFamily(tx, input);
  });
}

export async function issueLockedFamily(tx: SqlSession, input: FamilyGrant) {
  const { userSessionId, clientSessionId, clientCode, protocol, metadata } = input;
  const id = input.familyId ?? randomUUID();
  const currentTokenDigest = digest(input.refreshToken);
  const [created] = await tx
    .insert(family)
    .values({
      id,
      userSessionId,
      clientSessionId,
      clientCode,
      protocol,
      metadata,
      currentTokenDigest,
      expiresAt: clientDeadline(clientSessionId, input.ttlSeconds),
      replayRetentionExpiresAt: sql`(select ${userSessions.expiresAt} from ${userSessions} where ${userSessions.id}=${userSessionId})`,
    })
    .returning({ expiresAt: family.expiresAt });
  if (!created) throw new Error("Refresh family insert returned no record");
  await insertGeneration(tx, id, 1, currentTokenDigest, clientCode);
  return { kind: "issued", familyId: id, generation: 1, expiresAt: created.expiresAt } as const;
}

const identity = {
  familyId: family.id,
  clientCode: family.clientCode,
  clientSessionId: family.clientSessionId,
  userSessionId: family.userSessionId,
  protocol: family.protocol,
};

function presentation(db: SessionDb, tokenDigest: Buffer, clientCode: string) {
  return db
    .select({
      ...identity,
      currentGeneration: family.currentGeneration,
      metadata: family.metadata,
      createdAt: family.createdAt,
      expiresAt: family.expiresAt,
      graceFingerprint: family.graceFingerprint,
      graceSealedPayload: family.graceSealedPayload,
      kind: sql<"mismatch" | "expired" | "family_revoked" | "active" | "grace_eligible" | "replayed">`case
      when ${token.clientCode} <> ${clientCode} or ${family.clientCode} <> ${clientCode} then 'mismatch'
      when ${token.expiresAt} <= now() or ${family.replayRetentionExpiresAt} <= now() then 'expired'
      when ${family.status} <> 'active' or ${family.revokedAt} is not null then 'family_revoked'
      when ${token.status} = 'active' and ${family.expiresAt} <= now() then 'expired'
      when ${token.status} = 'active' and ${token.generation} = ${family.currentGeneration}
        and ${token.tokenDigest} = ${family.currentTokenDigest} then 'active'
      when ${token.status} = 'used' and ${token.generation} = ${family.currentGeneration} - 1
        and ${token.tokenDigest} = ${family.previousTokenDigest} and ${family.graceUntil} > now() then 'grace_eligible'
      else 'replayed' end`,
    })
    .from(token)
    .innerJoin(family, eq(family.id, token.familyId))
    .where(eq(token.tokenDigest, tokenDigest));
}

export async function inspect(db: SessionDb, refreshToken: string, expectedClientCode: string) {
  const [row] = await presentation(db, digest(refreshToken), expectedClientCode);
  if (!row) return { kind: "missing" } as const;
  const { kind, graceFingerprint, graceSealedPayload, ...record } = row;
  if (kind === "expired" || kind === "mismatch" || kind === "family_revoked") return { kind };
  return { kind, family: record };
}

export function revokeOidcRefreshToken(
  db: SessionDb,
  { refreshToken, clientCode, issuer }: { refreshToken: string; clientCode: string; issuer: string },
) {
  return inTransaction(db, async (tx) => {
    const [target] = await tx
      .select({ familyId: family.id })
      .from(token)
      .innerJoin(family, eq(family.id, token.familyId))
      .where(
        and(
          eq(token.tokenDigest, digest(refreshToken)),
          eq(token.clientCode, clientCode),
          eq(family.protocol, "oidc"),
          eq(family.clientCode, clientCode),
          sql`${family.metadata}->>'issuer' = ${issuer}`,
        ),
      )
      .for("update", { of: family });
    if (!target) return false;
    const familyRevoked = await revokeFamily(tx, target.familyId);
    const revoked = await tx
      .update(accessTokens)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(accessTokens.refreshFamilyId, target.familyId), isNull(accessTokens.revokedAt)));
    return familyRevoked || revoked.count > 0;
  });
}

async function lockPresentation(tx: SqlSession, tokenDigest: Buffer, clientCode: string) {
  const [target] = await tx
    .select(identity)
    .from(token)
    .innerJoin(family, eq(family.id, token.familyId))
    .where(eq(token.tokenDigest, tokenDigest));
  if (!target) return { kind: "missing" } as const;
  if (target.clientCode !== clientCode) return { kind: "mismatch" } as const;
  const session = await lockClient(tx, target, "update");
  if (!session) return { kind: "expired" } as const;
  // Read the token again after waiting for the client lock. At READ COMMITTED the first lookup can be stale.
  const [row] = await presentation(tx, tokenDigest, clientCode).for("update", { of: family });
  if (!row || row.familyId !== target.familyId) return { kind: "missing" } as const;
  return { kind: "locked", row, client: session.client } as const;
}

export function revokeOnReplay(db: SessionDb, refreshToken: string, expectedClientCode: string) {
  return inTransaction(db, async (tx) => {
    const locked = await lockPresentation(tx, digest(refreshToken), expectedClientCode);
    if (locked.kind !== "locked") return locked;
    const { kind, familyId } = locked.row;
    if (kind !== "replayed") return { kind };
    await revokeFamily(tx, familyId);
    return { kind: "revoked", familyId } as const;
  });
}

export type RefreshIssuanceHook = (tx: SqlSession, clientSessionId: string) => Promise<void>;

interface Rotation<Payload> {
  clientCode: string;
  familyId: string;
  oldRefreshToken: string;
  newRefreshToken: string;
  clientTtlSeconds: number;
  refreshTtlSeconds: number;
  access: AccessGrant & { ttlSeconds: number };
  graceWindowMs: number;
  graceFingerprint: string;
  gracePayload: Payload;
  gracePayloadSchema: z.ZodType<Payload>;
  onIssued?: RefreshIssuanceHook;
  nextMetadata?: Record<string, unknown>;
}

export function rotateOrClaimGrace<Payload>(db: SessionDb, input: Rotation<Payload>) {
  const { oldRefreshToken, clientCode, familyId, graceFingerprint, graceWindowMs, access } = input;
  if (!Number.isSafeInteger(graceWindowMs) || graceWindowMs < 0 || graceWindowMs > 60_000)
    throw new RangeError("Invalid grace window");
  const oldDigest = digest(oldRefreshToken);
  const binding = {
    oldRefreshToken,
    oldDigest: oldDigest.toString("hex"),
    clientId: clientCode,
    familyId,
    graceFingerprint,
  };
  return inTransaction(db, async (tx) => {
    const locked = await lockPresentation(tx, oldDigest, clientCode);
    if (locked.kind !== "locked") return locked;
    const { row, client } = locked;
    if (row.familyId !== familyId || row.protocol !== access.protocol) return { kind: "mismatch" } as const;
    if (row.kind === "grace_eligible" && graceWindowMs > 0) {
      if (row.graceFingerprint !== graceFingerprint) return { kind: "grace_conflict", familyId } as const;
      try {
        if (!row.graceSealedPayload) throw new Error("Missing sealed refresh payload");
        const payload = input.gracePayloadSchema.parse(unsealGrace(row.protocol, binding, row.graceSealedPayload));
        return { kind: "grace_hit", familyId, generation: row.currentGeneration, payload } as const;
      } catch (cause) {
        throw new CorruptGracePayloadError(cause);
      }
    }
    if (row.kind === "replayed" || row.kind === "grace_eligible") {
      await revokeFamily(tx, familyId);
      return { kind: "replayed", familyId } as const;
    }
    if (row.kind !== "active") return { kind: row.kind } as const;

    const parsed = input.gracePayloadSchema.safeParse(input.gracePayload);
    if (!parsed.success) throw new CorruptGracePayloadError(parsed.error);
    const payload = parsed.data;
    const generation = row.currentGeneration + 1;
    const nextDigest = digest(input.newRefreshToken);
    const { clientSessionId, userSessionId } = client;
    const refreshUntil = clientDeadline(clientSessionId, input.refreshTtlSeconds);
    const accessTtl = Math.min(access.ttlSeconds, input.refreshTtlSeconds);
    await extendLockedClient(tx, client, input.clientTtlSeconds);
    await tx
      .update(token)
      .set({
        status: "used",
        usedAt: sql`now()`,
        expiresAt: sql`(select ${family.replayRetentionExpiresAt} from ${family} where ${family.id}=${familyId})`,
      })
      .where(eq(token.tokenDigest, oldDigest));
    await tx
      .update(family)
      .set({
        previousTokenDigest: oldDigest,
        currentTokenDigest: nextDigest,
        currentGeneration: generation,
        expiresAt: refreshUntil,
        metadata: input.nextMetadata,
        ...(graceWindowMs > 0
          ? {
              graceUntil: sql`least(${refreshUntil},${deadline(accessTtl)},now()+${graceWindowMs} * interval '1 millisecond')`,
              graceFingerprint,
              graceSealedPayload: sealGrace(row.protocol, binding, payload),
            }
          : noGrace),
      })
      .where(eq(family.id, familyId));
    await insertGeneration(tx, familyId, generation, nextDigest, clientCode);
    await saveAccessToken(tx, {
      ...access,
      ttlSeconds: accessTtl,
      clientCode,
      clientSessionId,
      userSessionId,
      refreshFamilyId: familyId,
    });
    await input.onIssued?.(tx, clientSessionId);
    return { kind: "rotated", familyId, generation, payload } as const;
  });
}
