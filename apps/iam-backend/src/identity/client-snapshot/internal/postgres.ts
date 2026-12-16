import type { DbClient } from "@backend/platform/db";
import { clients, clientSsoSecrets as slots } from "@backend/platform/db/schema/public";
import { ClientSsoConfigSchema, ClientStatus } from "@iam/contracts-core";
import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";

const selectGenericClientColumns = () => ({
  id: clients.id,
  clientCode: clients.clientCode,
  clientName: clients.clientName,
  clientSecret: clients.clientSecret,
  url: clients.url,
  status: clients.status,
  description: clients.description,
  isDelete: clients.isDelete,
  createTime: clients.createTime,
  updateTime: clients.updateTime,
});

type GenericClientRow = Pick<typeof clients.$inferSelect, keyof ReturnType<typeof selectGenericClientColumns>>;

export function createGenericClientRepository<T>(db: DbClient, toRuntime: (row: GenericClientRow) => T) {
  const selection = selectGenericClientColumns();
  return {
    async getClientByCode(code: string) {
      const [row] = await db.select(selection).from(clients).where(eq(clients.clientCode, code)).limit(1);
      return row ? toRuntime(row) : null;
    },
    async getClientBySecret(secret: string) {
      const [row] = await db.select(selection).from(clients).where(eq(clients.clientSecret, secret)).limit(1);
      return row ? toRuntime(row) : null;
    },
  };
}

export function createClientSnapshotRepository(db: DbClient) {
  const activeSlots = db
    .select({
      credentialId: slots.credentialId,
      slot: slots.slot,
      digest: slots.digest,
      pepperVersion: slots.pepperVersion,
      createdAt: slots.createdAt,
      expiresAt: slots.expiresAt,
      revokedAt: slots.revokedAt,
      lastUsedAt: slots.lastUsedAt,
    })
    .from(slots)
    .innerJoin(clients, eq(clients.clientCode, slots.clientCode))
    .where(
      and(eq(slots.clientCode, sql.placeholder("clientCode")), isNull(slots.revokedAt), eq(clients.isDelete, false)),
    )
    .prepare("iam_active_client_sso_slots");
  const where = (code: string) => and(eq(clients.clientCode, code), eq(clients.isDelete, false));
  return {
    async loadClient(code: string) {
      const rows = await db
        .select({
          clientCode: clients.clientCode,
          clientName: clients.clientName,
          status: clients.status,
          ssoEnabled: clients.ssoEnabled,
          ssoConfig: clients.ssoConfig,
          admissionEnabled: clients.admissionEnabled,
          admissionFilter: clients.admissionFilter,
        })
        .from(clients)
        .where(where(code))
        .limit(1);
      return rows[0] ?? null;
    },
    async listEnabledSsoRedirectTargets() {
      const rows = await db
        .select({ clientCode: clients.clientCode, ssoConfig: clients.ssoConfig })
        .from(clients)
        .where(
          and(
            eq(clients.isDelete, false),
            inArray(clients.status, [ClientStatus.Enable, ClientStatus.Maintenance]),
            eq(clients.ssoEnabled, true),
          ),
        );
      return rows.flatMap(({ clientCode, ssoConfig }) => {
        const config = ClientSsoConfigSchema.safeParse(ssoConfig);
        return config.success ? [{ clientCode, ssoConfig: config.data }] : [];
      });
    },
    loadActiveSlots(clientCode: string) {
      return activeSlots.execute({ clientCode });
    },
    async recordPreviousSlotUsed(credentialId: string, nowIso: string, cutoffIso: string) {
      await db
        .update(slots)
        .set({ lastUsedAt: nowIso })
        .where(
          and(
            eq(slots.credentialId, credentialId),
            isNull(slots.revokedAt),
            or(isNull(slots.lastUsedAt), lte(slots.lastUsedAt, cutoffIso)),
          ),
        );
    },
  };
}
