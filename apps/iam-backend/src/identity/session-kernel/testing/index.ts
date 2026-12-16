import type { Database } from "@backend/platform/db";
import { relations } from "@backend/platform/db/relations";
import {
  accessTokens,
  authorizationCodes,
  clientSessions,
  protocolTransientStates,
  userSessions,
  users,
} from "@backend/platform/db/schema/public";
import { UserStatus } from "@iam/contracts-core";
import { and, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { createSessionKernel } from "../kernel/factory";
import { SessionStorageError } from "../kernel/model";
import { digest, verifyAccessToken } from "../postgres";

export function createSessionPostgresTestScope(db: Database, ttl: { user?: number; client?: number } = {}) {
  let unavailable = false;
  let fault: { action: string; after: boolean } | undefined;
  let interception: { action: string; callback: () => Promise<void> } | undefined;
  const observedDb = drizzle({
    client: db.$client,
    relations,
    logger: {
      logQuery() {
        if (unavailable) throw new Error("Session PostgreSQL unavailable");
      },
    },
  });
  function createFactoryForOperations<Operation extends object>(assertOperationActive: (operation: Operation) => void) {
    const kernel = createSessionKernel({
      db: observedDb,
      assertOperationActive,
      readSessionTtls: async () => ({
        userSessionTtlSeconds: ttl.user ?? 3600,
        clientSessionTtlSeconds: ttl.client ?? 1800,
      }),
    });
    const bind = kernel.forOperation;
    kernel.forOperation = (...args) => {
      const session = bind(...args);
      function wrap<Args extends unknown[], Result>(action: string, work: (...args: Args) => Promise<Result>) {
        return async (...args: Args) => {
          const current = fault?.action === action ? fault : undefined;
          if (current) fault = undefined;
          if (current && !current.after) throw new SessionStorageError("failed");
          const result = await work(...args);
          if (interception?.action === action) {
            const cb = interception.callback;
            interception = undefined;
            await cb();
          }
          if (current) throw new SessionStorageError("unknown");
          return result;
        };
      }
      return {
        ...session,
        async findLogoutTarget(bearer, kind) {
          const target = await wrap("resolveUser", session.findLogoutTarget)(bearer, kind);
          if (!target) return null;
          return {
            ...target,
            async revoke(reason) {
              if (fault?.action !== "revoke") return target.revoke(reason);
              const { after } = fault;
              fault = undefined;
              if (after) await target.revoke(reason);
              return { status: "unknown" as const };
            },
          };
        },
        openClientSession: wrap("open", session.openClientSession),
        resolveUserSession: wrap("resolveUser", session.resolveUserSession),
        verifyAccessToken: wrap("resolveClient", session.verifyAccessToken),
        revokeObservedUserSession: wrap("revoke", session.revokeObservedUserSession),
      };
    };
    return kernel;
  }
  return {
    db,
    createFactoryForOperations,
    failNext(action: string, after = false) {
      fault = { action, after };
    },
    afterNext(action: string, callback: () => Promise<void>) {
      interception = { action, callback };
    },
    setUnavailable(value: boolean) {
      unavailable = value;
    },
    async setPermission(subject: string, status: string) {
      unavailable = status === "unknown";
      if (!unavailable)
        await db
          .update(users)
          .set({ status: status === "disabled" ? UserStatus.Disable : UserStatus.Enable })
          .where(eq(users.subjectIdentifier, subject));
    },
    async bumpVersion(subject: string) {
      await db
        .update(users)
        .set({ accessVersion: sql`${users.accessVersion}+1` })
        .where(eq(users.subjectIdentifier, subject));
    },
    async inspect(target: { kind: "userSession" | "clientSession"; id: string }) {
      const [row] =
        target.kind === "userSession"
          ? await db.select().from(userSessions).where(eq(userSessions.id, target.id))
          : await db.select().from(clientSessions).where(eq(clientSessions.id, target.id));
      const expiresAt = row?.expiresAt.getTime();
      const record = row
        ? {
            ...row,
            kind: target.kind,
            state: row.revokedAt ? "terminated" : "active",
            createdAt: row.createdAt.getTime(),
            expiresAt,
          }
        : null;
      return { record, expiresAt };
    },
    async countRecords() {
      return (await db.$count(userSessions)) + (await db.$count(clientSessions));
    },
    async bearerStored(bearer: string) {
      return (
        (
          await db
            .select()
            .from(userSessions)
            .where(eq(userSessions.tokenDigest, digest(bearer)))
        )[0] ?? null
      );
    },
  };
}

export function protocolRows(
  db: Database,
  protocol: "custom_sso" | "oidc",
  codeKey: (client: string, code: string) => Buffer,
) {
  let failure: string | undefined;
  const codeWhere = (client: string, code: string) =>
    and(
      eq(authorizationCodes.protocol, protocol),
      eq(authorizationCodes.clientCode, client),
      eq(authorizationCodes.codeDigest, codeKey(client, code)),
    );
  async function codeBinding(client: string, code: string) {
    const [row] = await db
      .select({
        userSessionId: authorizationCodes.userSessionId,
        clientSessionId: authorizationCodes.clientSessionId,
      })
      .from(authorizationCodes)
      .where(codeWhere(client, code));
    if (!row) throw new Error("Missing authorization code");
    return row;
  }
  async function patchCode(client: string, code: string, patch: object) {
    const result = await db
      .update(authorizationCodes)
      .set({ payload: sql`${authorizationCodes.payload} || ${patch}::jsonb` })
      .where(codeWhere(client, code));
    if (!result.count) throw new Error("Missing authorization code");
  }
  const active = and(eq(accessTokens.protocol, protocol), isNull(accessTokens.revokedAt));
  function token(row: typeof accessTokens.$inferSelect) {
    return {
      ...row,
      id: row.tokenId,
      clientId: row.clientCode,
      digest: row.tokenDigest.toString("hex"),
      issuedAt: row.issuedAt.getTime(),
      expiresAt: row.expiresAt.getTime(),
    };
  }
  async function tokens() {
    return (await db.select().from(accessTokens).where(active)).map(token);
  }
  async function readToken(bearer: string) {
    if (!(await verifyAccessToken(db, { bearer, protocol }))) return null;
    const [row] = await db
      .select()
      .from(accessTokens)
      .where(and(active, eq(accessTokens.tokenDigest, digest(bearer))));
    return row ? token(row) : null;
  }
  async function snapshot() {
    const rows = await db.select().from(authorizationCodes).where(eq(authorizationCodes.protocol, protocol));
    const transient = await db.select().from(protocolTransientStates);
    return [
      ...rows.map((row) => ({
        kind: row.consumedAt ? "code-used" : "code",
        key: row.codeDigest.toString("hex"),
        value: JSON.stringify(row.payload),
        expiresAt: row.expiresAt.getTime(),
      })),
      ...transient
        .filter((row) => row.kind.startsWith(protocol))
        .map((row) => ({
          kind: row.kind,
          key: row.handleDigest.toString("hex"),
          value: JSON.stringify(row.payload),
          expiresAt: row.expiresAt.getTime(),
        })),
      ...(await tokens()).map((row) => ({
        kind: "token",
        key: row.digest,
        value: JSON.stringify(row),
        expiresAt: row.expiresAt,
      })),
    ].sort((a, b) => a.key.localeCompare(b.key));
  }
  return {
    db: drizzle({
      client: db.$client,
      relations,
      logger: {
        logQuery(query) {
          if (failure && query.toLowerCase().includes(failure)) {
            failure = undefined;
            throw new Error("Injected PostgreSQL statement failure");
          }
        },
      },
    }),
    failQuery(fragment: string) {
      failure = fragment;
    },
    codeBinding,
    async asLegacyCode(client: string, code: string) {
      const { userSessionId, clientSessionId } = await codeBinding(client, code);
      const codeId = code.slice(3);
      const codeDigest = digest(JSON.stringify([client, userSessionId, clientSessionId, codeId]));
      await db.update(authorizationCodes).set({ codeDigest }).where(codeWhere(client, code));
      return `${codeId}.${userSessionId}.${clientSessionId}`;
    },
    patchCode,
    readToken,
    tokens,
    snapshot,
    async codeExpiry(client: string, code: string) {
      return (await db.select().from(authorizationCodes).where(codeWhere(client, code)))[0]?.expiresAt.getTime();
    },
    async corruptCode(client: string, code: string) {
      await patchCode(client, code, { version: 0 });
    },
    async patchLogout(handle: string, patch: object) {
      if ("expiresAt" in patch) {
        await db
          .update(protocolTransientStates)
          .set({ createdAt: new Date(Date.now() - 2000), expiresAt: new Date(Date.now() - 1000) })
          .where(eq(protocolTransientStates.handleDigest, digest(handle)));
        return;
      }
      await db
        .update(protocolTransientStates)
        .set({ payload: sql`${protocolTransientStates.payload} || ${patch}::jsonb` })
        .where(eq(protocolTransientStates.handleDigest, digest(handle)));
    },
  };
}
