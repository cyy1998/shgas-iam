import { ClientCodeExistsError } from "@backend/directory/domain/client";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { compactUpdate, firstRow, ilikeContainsIf, inArrayIf } from "@backend/platform/db/query-utils";
import { clientDelegations, clients, roles, users } from "@backend/platform/db/schema/public";
import type { SqlSession } from "@backend/platform/unit-of-work";
import { ClientDelegationStatus } from "@iam/contracts-core";
import { and, count, eq, exists, isNotNull, ne, or, sql } from "drizzle-orm";
import { toAdminClientRecord } from "../admin-schema";
import { ClientSsoAdminDtoSchema, ClientSsoAdminRecordSchema } from "../sso-schema";
import type {
  ClientCreateDto,
  ClientInputDto,
  ClientPaginationQueryDto,
  ClientUpdateDto,
  ClientWriteTarget,
} from "./admin-types";
import type { ClientSsoStorageUpdate } from "./sso-types";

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
};

const clientColumns = {
  ...clientSsoColumns,
  clientSecret: clients.clientSecret,
  createTime: clients.createTime,
  updateTime: clients.updateTime,
  hasSsoSecret: isNotNull(clients.ssoSecret),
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
    async lockClientByCode(clientCode: string) {
      const row = firstRow(
        await db.select(clientColumns).from(clients).where(undeletedClientByCode(clientCode)).for("update"),
      );
      return row === null ? null : toAdminClientRecord(row);
    },
    async getAnyClientByCode(clientCode: string) {
      const row = firstRow(await db.select(clientColumns).from(clients).where(eq(clients.clientCode, clientCode)));
      return row === null ? null : toAdminClientRecord(row);
    },
    async findAnyClientIdByCode(clientCode: string) {
      return firstRow(
        await db.select({ id: clients.id }).from(clients).where(eq(clients.clientCode, clientCode)).limit(1),
      );
    },
    async lockClientById(id: number) {
      const row = firstRow(
        await db
          .select(clientColumns)
          .from(clients)
          .where(and(eq(clients.id, id), eq(clients.isDelete, false)))
          .for("update"),
      );
      return row === null ? null : toAdminClientRecord(row);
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
    async updateClientByCode(clientCode: string, data: ClientUpdateDto) {
      const rows = await db
        .update(clients)
        .set(toClientStorageUpdate(data))
        .where(undeletedClientByCode(clientCode))
        .returning(clientColumns);
      const row = firstRow(rows);
      return row === null ? null : toAdminClientRecord(row);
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

function toClientStorageUpdate(data: ClientUpdateDto | Omit<ClientInputDto, "clientCode" | "id">) {
  const { extAttributes, ...update } = compactUpdate(data);
  if (extAttributes === undefined) return update;
  return {
    ...update,
    extAttributes: sql`${JSON.stringify(extAttributes)}::text::jsonb`,
  };
}

const ssoColumns = {
  ...clientSsoColumns,
  ssoSecret: clients.ssoSecret,
  ssoCredentialId: clients.ssoCredentialId,
  ssoSecretUpdatedAt: clients.ssoSecretUpdatedAt,
};

const detailColumns = {
  ...clientSsoColumns,
  hasSsoSecret: isNotNull(clients.ssoSecret),
};

export function createClientSsoRepository(db: ClientSql) {
  const parse = (rows: unknown[]) => (rows[0] === undefined ? null : ClientSsoAdminRecordSchema.parse(rows[0]));
  return {
    async getDetail(clientCode: string) {
      const rows = await db.select(detailColumns).from(clients).where(undeletedClientByCode(clientCode));
      return rows[0] === undefined ? null : ClientSsoAdminDtoSchema.parse(rows[0]);
    },
    async get(clientCode: string) {
      return parse(await db.select(ssoColumns).from(clients).where(undeletedClientByCode(clientCode)));
    },
    async lock(target: ClientWriteTarget, includeDeleted = false) {
      const matchTarget = typeof target === "string" ? eq(clients.clientCode, target) : eq(clients.id, target.id);
      return parse(
        await db
          .select(ssoColumns)
          .from(clients)
          .where(and(matchTarget, includeDeleted ? undefined : eq(clients.isDelete, false)))
          .for("update"),
      );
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
    async update(clientCode: string, patch: ClientSsoStorageUpdate) {
      try {
        return parse(
          await db.update(clients).set(patch).where(undeletedClientByCode(clientCode)).returning(ssoColumns),
        );
      } catch {
        // Drizzle driver errors may contain SQL parameters, including the new plaintext Secret.
        throw new Error("Client SSO storage update failed");
      }
    },
  };
}

const admissionColumns = {
  id: clients.id,
  clientCode: clients.clientCode,
  clientName: clients.clientName,
  enabled: clients.admissionEnabled,
  filter: clients.admissionFilter,
};

export function createClientAdmissionRepository(db: ClientSql) {
  async function update(
    clientCode: string,
    patch:
      | { admissionFilter: NonNullable<typeof clients.$inferInsert.admissionFilter> }
      | { admissionEnabled: boolean },
  ) {
    const rows = await db
      .update(clients)
      .set(patch)
      .where(undeletedClientByCode(clientCode))
      .returning({ id: clients.id });
    return rows.length === 1;
  }

  return {
    async findSubjectIdentifier(userId: number) {
      const [row] = await db
        .select({ subjectIdentifier: users.subjectIdentifier })
        .from(users)
        .where(and(eq(users.id, userId), eq(users.isDelete, false)));
      return row?.subjectIdentifier ?? null;
    },
    async get(clientCode: string) {
      const [row] = await db.select(admissionColumns).from(clients).where(undeletedClientByCode(clientCode));
      return row ?? null;
    },
    async lock(clientCode: string) {
      const [row] = await db
        .select(admissionColumns)
        .from(clients)
        .where(undeletedClientByCode(clientCode))
        .for("update");
      return row ?? null;
    },
    save(clientCode: string, filter: NonNullable<typeof clients.$inferInsert.admissionFilter>) {
      return update(clientCode, { admissionFilter: filter });
    },
    setEnabled(clientCode: string, enabled: boolean) {
      return update(clientCode, { admissionEnabled: enabled });
    },
  };
}
