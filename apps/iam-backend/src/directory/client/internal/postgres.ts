import { ClientCodeExistsError } from "@backend/directory/domain/client";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { compactUpdate, firstRow, ilikeContainsIf, inArrayIf } from "@backend/platform/db/query-utils";
import { clientDelegations, clients, roles, users } from "@backend/platform/db/schema/public";
import type { SqlSession } from "@backend/platform/unit-of-work";
import { ClientDelegationStatus } from "@iam/contracts-core";
import { and, count, eq, exists, isNotNull, ne, or, sql } from "drizzle-orm";
import { toAdminClientRecord } from "../admin-schema";
import { toClientSsoAdminDto } from "../sso-schema";
import type {
  AdminClientRecord,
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
  hasSsoSecret: isNotNull(clients.ssoSecret),
};

const clientColumns = {
  ...clientSsoColumns,
  clientSecret: clients.clientSecret,
  createTime: clients.createTime,
  updateTime: clients.updateTime,
};

const ssoCredentialColumns = {
  id: clients.id,
  clientCode: clients.clientCode,
  clientName: clients.clientName,
  ssoSecret: clients.ssoSecret,
  ssoCredentialId: clients.ssoCredentialId,
  ssoSecretUpdatedAt: clients.ssoSecretUpdatedAt,
};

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
      const row = firstRow(await db.select(clientSsoColumns).from(clients).where(undeletedClientByCode(clientCode)));
      return row === null ? null : toClientSsoAdminDto(row);
    },
    async getSsoCredential(clientCode: string) {
      return firstRow(await db.select(ssoCredentialColumns).from(clients).where(undeletedClientByCode(clientCode)));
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
