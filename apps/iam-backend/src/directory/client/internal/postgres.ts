import { ClientCodeExistsError } from "@backend/directory/domain/client";
import type { SqlSession } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { compactUpdate, firstRow, ilikeContainsIf, inArrayIf } from "@backend/platform/db/query-utils";
import {
  clientDelegations,
  clients,
  roles,
  clientSsoSecrets as slots,
  users,
} from "@backend/platform/db/schema/public";
import { ClientDelegationStatus } from "@iam/contracts-core";
import { and, count, eq, exists, isNull, ne, or, sql } from "drizzle-orm";
import { toAdminClientRecord } from "../admin-schema";
import { toClientSsoAdminDto, toClientSsoSecretState } from "../sso-schema";
import type {
  ClientAdmissionFilter,
  ClientCreateDto,
  ClientPaginationQueryDto,
  ClientSsoStorageUpdate,
  ClientUpdateDto,
} from "./admin-types";

type ClientSql = Omit<SqlSession, "rollback" | "setTransaction">;

function undeletedClientByCode(clientCode: string) {
  return and(eq(clients.clientCode, clientCode), eq(clients.isDelete, false));
}

const clientSsoColumns = {
  id: clients.id,
  clientCode: clients.clientCode,
  clientName: clients.clientName,
  status: clients.status,
  isDelete: clients.isDelete,
  url: clients.url,
  description: clients.description,
  ssoConfig: clients.ssoConfig,
  ssoEnabled: clients.ssoEnabled,
  hasSsoSecret: sql<boolean>`EXISTS (SELECT 1 FROM ${slots} s WHERE s.client_code = "client"."client_code" AND s.slot = 'current' AND s.revoked_at IS NULL)`,
};

const clientColumns = {
  ...clientSsoColumns,
  clientSecret: clients.clientSecret,
  createTime: clients.createTime,
  updateTime: clients.updateTime,
};

const slotMetadata = {
  credentialId: slots.credentialId,
  slot: slots.slot,
  createdAt: slots.createdAt,
  expiresAt: slots.expiresAt,
  lastUsedAt: slots.lastUsedAt,
};

function activeSlots(clientCode: string) {
  return and(eq(slots.clientCode, clientCode), isNull(slots.revokedAt));
}

const admissionColumns = {
  enabled: clients.admissionEnabled,
  filter: clients.admissionFilter,
};

const admissionLockColumns = {
  id: clients.id,
  clientCode: clients.clientCode,
  clientName: clients.clientName,
  clientSecret: clients.clientSecret,
  ...admissionColumns,
};

export function createClientRepository(db: ClientSql) {
  return {
    async createClient(clientDto: ClientCreateDto) {
      const { extAttributes, ...data } = clientDto;
      try {
        const rows = await db
          .insert(clients)
          .values({
            ...data,
            extAttributes: sql`${JSON.stringify(extAttributes)}::text::jsonb`,
          })
          .returning(clientColumns);
        const row = firstRow(rows);
        return row === null ? null : toAdminClientRecord(row);
      } catch (error) {
        const detail = extractPostgresError(error);
        if (
          detail?.code === "23505" &&
          (detail.constraint === "client_client_code_unique" || detail.constraint === "client_client_code_key")
        ) {
          throw new ClientCodeExistsError();
        }
        throw error;
      }
    },
    async getClientByCode(clientCode: string) {
      const row = firstRow(await db.select(clientColumns).from(clients).where(undeletedClientByCode(clientCode)));
      return row === null ? null : toAdminClientRecord(row);
    },
    async getSsoDetail(clientCode: string) {
      const rows = await db
        .select({ client: clientSsoColumns, metadata: slotMetadata })
        .from(clients)
        .leftJoin(slots, and(eq(slots.clientCode, clients.clientCode), isNull(slots.revokedAt)))
        .where(undeletedClientByCode(clientCode));
      if (!rows[0]) return null;
      return {
        ...toClientSsoAdminDto(rows[0].client),
        ssoSecretState: toClientSsoSecretState(rows.flatMap((row) => (row.metadata ? [row.metadata] : []))),
      };
    },
    async listActiveSsoSlots(clientCode: string) {
      return db.select(slotMetadata).from(slots).where(activeSlots(clientCode));
    },
    async insertSsoSecret(
      row: Pick<typeof slots.$inferInsert, "credentialId" | "clientCode" | "digest" | "pepperVersion" | "createdAt">,
    ) {
      try {
        await db.insert(slots).values({ ...row, slot: "current" });
      } catch {
        // Drizzle errors can include bound digest bytes.
        throw new Error("Client SSO credential insert failed");
      }
    },
    async demoteSsoSecret(credentialId: string, expiresAt: string) {
      await db.update(slots).set({ slot: "previous", expiresAt }).where(eq(slots.credentialId, credentialId));
    },
    async revokeSsoSecrets(clientCode: string, revokedAt: string, scope: "previous" | "all") {
      return db
        .update(slots)
        .set({ revokedAt })
        .where(and(activeSlots(clientCode), scope === "previous" ? eq(slots.slot, "previous") : undefined))
        .returning({ credentialId: slots.credentialId, expiresAt: slots.expiresAt });
    },
    async getAdmission(clientCode: string) {
      return firstRow(await db.select(admissionColumns).from(clients).where(undeletedClientByCode(clientCode)));
    },
    async findSubjectIdentifier(userId: number) {
      const [row] = await db
        .select({ subjectIdentifier: users.subjectIdentifier })
        .from(users)
        .where(and(eq(users.id, userId), eq(users.isDelete, false)));
      return row?.subjectIdentifier ?? null;
    },
    async findAnyClientIdByCode(clientCode: string) {
      return firstRow(
        await db.select({ id: clients.id }).from(clients).where(eq(clients.clientCode, clientCode)).limit(1),
      );
    },
    async searchClientsPaged(dto: ClientPaginationQueryDto) {
      const where = clientsSearchWhere(dto);
      const [rows, totalRows] = await Promise.all([
        db
          .select(clientColumns)
          .from(clients)
          .where(where)
          .orderBy(clients.id)
          .limit(dto.pageSize)
          .offset((dto.pageNum - 1) * dto.pageSize),
        db.select({ value: count() }).from(clients).where(where),
      ]);
      return {
        rows: rows.map(toAdminClientRecord),
        total: firstRow(totalRows)?.value ?? 0,
      };
    },
    async lockClient(clientCode: string, includeDeleted = false) {
      const row = firstRow(
        await db
          .select(clientColumns)
          .from(clients)
          .where(includeDeleted ? eq(clients.clientCode, clientCode) : undeletedClientByCode(clientCode))
          .for("update"),
      );
      return row === null ? null : toAdminClientRecord(row);
    },
    async lockClientAdmission(clientCode: string) {
      return firstRow(
        await db.select(admissionLockColumns).from(clients).where(undeletedClientByCode(clientCode)).for("update"),
      );
    },
    async updateInternalApiSecret(
      clientCode: string,
      data: Pick<ClientUpdateDto, "extAttributes"> & { clientSecret: string },
    ) {
      const row = firstRow(
        await db
          .update(clients)
          .set(toClientStorageUpdate(data))
          .where(undeletedClientByCode(clientCode))
          .returning(clientColumns),
      );
      return row === null ? null : toAdminClientRecord(row);
    },
    async updateSsoFields(clientCode: string, patch: ClientSsoStorageUpdate) {
      try {
        const row = firstRow(
          await db.update(clients).set(patch).where(undeletedClientByCode(clientCode)).returning(clientColumns),
        );
        return row === null ? null : toAdminClientRecord(row);
      } catch {
        throw new Error("Client SSO storage update failed");
      }
    },
    async updateAdmission(
      clientCode: string,
      patch: { admissionFilter: ClientAdmissionFilter } | { admissionEnabled: boolean },
    ) {
      const rows = await db
        .update(clients)
        .set(patch)
        .where(undeletedClientByCode(clientCode))
        .returning({ id: clients.id });
      return rows.length === 1;
    },
    async getDeletionBlockers(clientId: number) {
      const openDelegations = db
        .select({ id: clientDelegations.id })
        .from(clientDelegations)
        .where(
          and(eq(clientDelegations.clientId, clientId), ne(clientDelegations.status, ClientDelegationStatus.Disable)),
        );
      const undeletedRoles = db
        .select({ id: roles.id })
        .from(roles)
        .where(and(eq(roles.clientId, clientId), eq(roles.isDelete, false)));
      const [blockers] = await db
        .select({
          hasOpenDelegations: exists(openDelegations).mapWith(Boolean),
          hasUndeletedRoles: exists(undeletedRoles).mapWith(Boolean),
        })
        .from(sql`(select 1) as probe`);
      if (!blockers) throw new Error("Client deletion blockers returned no row");
      return blockers;
    },
    async softDelete(clientCode: string) {
      return firstRow(
        await db
          .update(clients)
          .set({ isDelete: true })
          .where(undeletedClientByCode(clientCode))
          .returning({ id: clients.id }),
      );
    },
  };
}

export type ClientRepository = ReturnType<typeof createClientRepository>;

function clientsSearchWhere(dto: ClientPaginationQueryDto) {
  const { fuzzyConditions, exactConditions } = dto.conditions;
  const text = fuzzyConditions.text;
  return and(
    text !== undefined
      ? or(
          ilikeContainsIf(clients.clientCode, text),
          ilikeContainsIf(clients.clientName, text),
          ilikeContainsIf(clients.url, text),
          ilikeContainsIf(clients.description, text),
        )
      : undefined,
    inArrayIf(clients.status, exactConditions.statuses),
    exactConditions.ssoEnabled === undefined ? undefined : eq(clients.ssoEnabled, exactConditions.ssoEnabled),
    exactConditions.ssoProtocols === undefined
      ? undefined
      : exactConditions.ssoProtocols.length === 0
        ? sql`false`
        : or(...exactConditions.ssoProtocols.map((protocol) => sql`${clients.ssoConfig}->>'protocol' = ${protocol}`)),
    eq(clients.isDelete, false),
  );
}

function toClientStorageUpdate(data: ClientUpdateDto) {
  const { extAttributes, ...update } = compactUpdate(data);
  if (extAttributes === undefined) return update;
  return {
    ...update,
    extAttributes: sql`${JSON.stringify(extAttributes)}::text::jsonb`,
  };
}
