import { randomUUID } from "node:crypto";
import {
  accessTokens as at,
  clientSessions as cs,
  refreshTokenFamilies as rf,
  users as u,
  userSessions as us,
} from "@backend/platform/db/schema/public";
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import {
  type ClientBinding,
  clientDeadline,
  clientRecord,
  liveBinding,
  type Protocol,
  rootRecord,
  sessionFields,
  validClient,
} from "./sessions";
import { digest, type SessionDb } from "./shared";

export type AccessGrant = {
  bearer: string;
  tokenId?: string;
  ttlSeconds: number;
  lifetime?: { issuedAt: number; expiresAt: number };
} & ({ protocol: "oidc"; issuer: string; scope: string } | { protocol: "custom_sso"; issuer?: never; scope?: string });

export async function saveAccessToken(
  db: SessionDb,
  input: ClientBinding & AccessGrant & { refreshFamilyId?: string },
) {
  const expiresAt = input.lifetime
    ? sql`least(${new Date(input.lifetime.expiresAt).toISOString()}::timestamptz,(select ${cs.expiresAt} from ${cs} where ${cs.id}=${input.clientSessionId}))`
    : clientDeadline(input.clientSessionId, input.ttlSeconds);
  const [token] = await db
    .insert(at)
    .values({
      tokenDigest: digest(input.bearer),
      tokenId: input.tokenId ?? randomUUID(),
      userSessionId: input.userSessionId,
      clientSessionId: input.clientSessionId,
      clientCode: input.clientCode,
      protocol: input.protocol,
      issuer: input.issuer,
      issuedAt: input.lifetime ? new Date(input.lifetime.issuedAt) : undefined,
      scope: input.scope,
      refreshFamilyId: input.refreshFamilyId,
      expiresAt:
        input.refreshFamilyId === undefined
          ? expiresAt
          : sql`least(${expiresAt},
        (select ${rf.expiresAt} from ${rf} where ${rf.id} = ${input.refreshFamilyId}))`,
    })
    .returning({ tokenDigest: at.tokenDigest, tokenId: at.tokenId, issuedAt: at.issuedAt, expiresAt: at.expiresAt });
  if (!token) throw new Error("Access token insert returned no record");
  return token;
}

export async function revokeAccessTokenByDigest(db: SessionDb, tokenDigest: Buffer, expectedIssuer?: string) {
  const rows = await db
    .update(at)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(at.tokenDigest, tokenDigest),
        isNull(at.revokedAt),
        expectedIssuer === undefined ? undefined : eq(at.issuer, expectedIssuer),
      ),
    )
    .returning({ id: at.tokenId });
  return rows.length === 1;
}

async function readAccessToken(
  db: SessionDb,
  input: {
    bearer: string;
    protocol: Protocol;
    expectedClientCode?: string;
    expectedIssuer?: string;
  },
  logout = false,
) {
  const [row] = await db
    .select({
      ...sessionFields,
      token: {
        tokenId: at.tokenId,
        protocol: at.protocol,
        issuer: at.issuer,
        scope: at.scope,
        issuedAt: at.issuedAt,
        expiresAt: at.expiresAt,
        refreshFamilyId: at.refreshFamilyId,
      },
    })
    .from(at)
    .innerJoin(
      cs,
      and(eq(cs.id, at.clientSessionId), eq(cs.userSessionId, at.userSessionId), eq(cs.clientCode, at.clientCode)),
    )
    .innerJoin(us, eq(us.id, cs.userSessionId))
    .innerJoin(u, eq(u.id, us.userId))
    .leftJoin(
      rf,
      and(
        eq(rf.id, at.refreshFamilyId),
        eq(rf.protocol, at.protocol),
        eq(rf.clientCode, at.clientCode),
        eq(rf.clientSessionId, at.clientSessionId),
        eq(rf.userSessionId, at.userSessionId),
      ),
    )
    .where(
      and(
        eq(at.tokenDigest, digest(input.bearer)),
        eq(at.protocol, input.protocol),
        input.expectedClientCode === undefined ? undefined : eq(at.clientCode, input.expectedClientCode),
        input.expectedIssuer === undefined ? undefined : eq(at.issuer, input.expectedIssuer),
        isNull(at.revokedAt),
        gt(at.expiresAt, sql`now()`),
        logout ? liveBinding : validClient,
        or(
          isNull(at.refreshFamilyId),
          and(eq(rf.status, "active"), isNull(rf.revokedAt), gt(rf.expiresAt, sql`now()`)),
        ),
      ),
    );
  if (!row) return null;
  return {
    token: row.token,
    clientSession: clientRecord(row.clientSession, row.subjectIdentifier),
    userSession: rootRecord(row.userSession, row.subjectIdentifier),
  };
}

export function verifyAccessToken(db: SessionDb, input: Parameters<typeof readAccessToken>[1]) {
  return readAccessToken(db, input);
}

export async function findCustomSsoLogoutTarget(db: SessionDb, bearer: string) {
  const session = await readAccessToken(db, { bearer, protocol: "custom_sso" }, true);
  return session
    ? {
        id: session.userSession.userSessionId,
        subjectIdentifier: session.userSession.subjectIdentifier,
        clientCode: session.clientSession.clientCode,
      }
    : null;
}
