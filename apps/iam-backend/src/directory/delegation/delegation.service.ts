import { DomainBusinessError, DomainHttpStatus } from "@backend/directory/domain";
import { UserNotFoundError } from "@backend/directory/domain/user";
import type { DbClient, DbTransaction } from "@backend/platform/db";
import { compactUpdate, firstRow } from "@backend/platform/db/query-utils";
import {
  clients,
  clientDelegations as delegations,
  organizationClosures,
  organizations,
  users,
} from "@backend/platform/db/schema/public";
import {
  ClientDelegationStatus,
  ClientStatus,
  CommonErrorCode,
  OrganizationStatus,
  UserStatus,
} from "@iam/contracts-core";
import type {
  DelegationCreateInput,
  DelegationDetail,
  DelegationSearchInput,
  DelegationUpdateInput,
} from "@iam/contracts-core/delegation";
import {
  DelegationCreateSchema,
  DelegationDetailSchema,
  DelegationSearchSchema,
  DelegationUpdateSchema,
} from "@iam/contracts-core/delegation";
import type { AuditActorType, AuditRequestContext } from "@iam/contracts-directory/audit";
import { and, desc, eq, exists, getTableColumns, gte, ilike, inArray, lte, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  ClientDelegationConflictError,
  ClientDelegationEndedError,
  ClientDelegationNotFoundError,
  validateClientDelegationCandidate,
} from "./client-delegation";
export type DelegationWriteScope =
  | { kind: "all" }
  | { kind: "client"; clientId: number }
  | { kind: "delegator"; userId: number };
export type DelegationReadScope = DelegationWriteScope | { kind: "delegatee"; userId: number };
export type DelegationSelectorQuery = { purpose: "create" | "filter"; search?: string };
export type DelegationCommandContext = {
  actionPrefix: "admin" | "sso" | "internal";
  actor: {
    actorType: AuditActorType;
    actorUserId?: number | null;
    actorUsername?: string | null;
    actorClientCode?: string | null;
    actorSystemKey?: string | null;
  };
  requestContext?: Partial<AuditRequestContext> | null;
};
export type DelegationAuditEvent = DelegationCommandContext["actor"] &
  Partial<AuditRequestContext> & {
    action: string;
    outcome: "success";
    targetType: "delegation";
    targetId: number;
    details: Record<string, unknown>;
  };
export interface DelegationServiceDependencies {
  db: DbClient;
  recordAudit: (tx: DbTransaction, event: DelegationAuditEvent) => Promise<void>;
}

function invalid(message: string): never {
  throw new DomainBusinessError(message, { code: CommonErrorCode.BadRequest, httpStatus: DomainHttpStatus.BadRequest });
}
function scopePredicate(scope: DelegationReadScope) {
  switch (scope.kind) {
    case "all":
      return undefined;
    case "client":
      return eq(delegations.clientId, scope.clientId);
    case "delegator":
      return eq(delegations.delegatorUserId, scope.userId);
    case "delegatee":
      return eq(delegations.delegateeUserId, scope.userId);
    default:
      return invalid("委托访问范围无效");
  }
}
const delegator = alias(users, "delegation_delegator");
const delegatee = alias(users, "delegation_delegatee");

const userSummary = { id: users.id, username: users.username, name: users.name, isDelete: users.isDelete };
const clientSummary = {
  id: clients.id,
  clientCode: clients.clientCode,
  clientName: clients.clientName,
  isDelete: clients.isDelete,
};
const organizationSummary = {
  id: organizations.id,
  orgCode: organizations.orgCode,
  orgName: organizations.orgName,
  isDelete: organizations.isDelete,
};
type DelegationSummaries = Pick<DelegationDetail, "delegatorUser" | "delegateeUser" | "client" | "organizationScope">;

async function readRelatedSummaries(
  db: DbClient,
  filters: { delegatee: ReturnType<typeof and>; client: ReturnType<typeof and>; organization: ReturnType<typeof and> },
) {
  const [row] = await db
    .select({ delegateeUser: userSummary, client: clientSummary, organizationScope: organizationSummary })
    .from(sql`(select 1) as probe`)
    .leftJoin(users, filters.delegatee)
    .leftJoin(clients, filters.client)
    .leftJoin(organizations, filters.organization);
  if (!row) throw new Error("Delegation summary query returned no row");
  return row;
}

function toDelegationDetail(row: typeof delegations.$inferSelect, summaries: DelegationSummaries) {
  return DelegationDetailSchema.parse({
    ...row,
    ...summaries,
    delegatorUsername: summaries.delegatorUser.username,
    delegatorName: summaries.delegatorUser.name,
    delegateeUsername: summaries.delegateeUser.username,
    delegateeName: summaries.delegateeUser.name,
  });
}

async function details(db: DbClient, where: ReturnType<typeof and>) {
  const rows = await db
    .select({
      ...getTableColumns(delegations),
      delegatorUser: {
        id: delegator.id,
        username: delegator.username,
        name: delegator.name,
        isDelete: delegator.isDelete,
      },
      delegateeUser: {
        id: delegatee.id,
        username: delegatee.username,
        name: delegatee.name,
        isDelete: delegatee.isDelete,
      },
      client: clientSummary,
      organizationScope: organizationSummary,
    })
    .from(delegations)
    .innerJoin(delegator, eq(delegator.id, delegations.delegatorUserId))
    .innerJoin(delegatee, eq(delegatee.id, delegations.delegateeUserId))
    .innerJoin(clients, eq(clients.id, delegations.clientId))
    .innerJoin(organizations, eq(organizations.id, delegations.organizationScopeId))
    .where(where)
    .orderBy(desc(delegations.id));
  return rows.map((row) => toDelegationDetail(row, row));
}

function overlapsDelegationPeriod({ startTime, endTime }: { startTime?: Date; endTime?: Date }) {
  return and(
    startTime === undefined ? undefined : gte(delegations.endTime, startTime),
    endTime === undefined ? undefined : lte(delegations.startTime, endTime),
  );
}

async function assertNoConflict(db: DbClient, candidate: typeof delegations.$inferInsert, excludeId?: number) {
  if (candidate.status === ClientDelegationStatus.Disable) return;
  const conflict = await db
    .select({ id: delegations.id })
    .from(delegations)
    .where(
      and(
        eq(delegations.delegatorUserId, candidate.delegatorUserId),
        eq(delegations.clientId, candidate.clientId),
        ne(delegations.status, ClientDelegationStatus.Disable),
        overlapsDelegationPeriod(candidate),
        excludeId === undefined ? undefined : ne(delegations.id, excludeId),
        or(
          eq(delegations.organizationScopeId, candidate.organizationScopeId),
          exists(
            db
              .select({ value: sql`1` })
              .from(organizationClosures)
              .where(
                or(
                  and(
                    eq(organizationClosures.ancestorId, candidate.organizationScopeId),
                    eq(organizationClosures.descendantId, delegations.organizationScopeId),
                  ),
                  and(
                    eq(organizationClosures.descendantId, candidate.organizationScopeId),
                    eq(organizationClosures.ancestorId, delegations.organizationScopeId),
                  ),
                ),
              ),
          ),
        ),
      ),
    )
    .limit(1);
  if (conflict.length) throw new ClientDelegationConflictError("同一应用在相交的组织范围和期间内已有委托");
}

export function createDelegationService(deps: DelegationServiceDependencies) {
  const audit = async (
    tx: Parameters<DelegationServiceDependencies["recordAudit"]>[0],
    operation: "create" | "update",
    id: number,
    context: DelegationCommandContext,
    eventDetails: Record<string, unknown>,
  ) => {
    await deps.recordAudit(tx, {
      ...context.requestContext,
      ...context.actor,
      action: `${context.actionPrefix}.delegation.${operation}`,
      outcome: "success",
      targetType: "delegation",
      targetId: id,
      details: eventDetails,
    });
  };
  async function create(input: DelegationCreateInput, scope: DelegationWriteScope, context: DelegationCommandContext) {
    const dto = DelegationCreateSchema.parse(input);
    if (scope.kind !== "all" && scope.kind !== "client" && scope.kind !== "delegator") invalid("此范围不允许管理委托");
    return deps.db.transaction(async (tx) => {
      const ownerFilter =
        scope.kind === "delegator"
          ? eq(users.id, scope.userId)
          : dto.delegatorUsername
            ? eq(users.username, dto.delegatorUsername)
            : invalid("必须指定委托人");
      const lockedOwner = firstRow(
        await tx
          .select({ ...userSummary, status: users.status })
          .from(users)
          .where(and(ownerFilter, eq(users.isDelete, false)))
          .for("update"),
      );
      if (!lockedOwner || lockedOwner.status !== UserStatus.Enable) invalid("委托人不存在或未启用");
      const { status: _status, ...owner } = lockedOwner;
      if (scope.kind === "delegator" && dto.delegatorUsername !== undefined && dto.delegatorUsername !== owner.username)
        invalid("不能为其他用户创建委托");
      const clientId = scope.kind === "client" ? scope.clientId : dto.clientId;
      const { delegateeUser, client, organizationScope } = await readRelatedSummaries(tx, {
        delegatee: and(
          eq(users.username, dto.delegateeUsername),
          eq(users.isDelete, false),
          eq(users.status, UserStatus.Enable),
        ),
        client:
          clientId === undefined
            ? sql`false`
            : and(eq(clients.id, clientId), eq(clients.isDelete, false), eq(clients.status, ClientStatus.Enable)),
        organization: and(
          eq(organizations.orgCode, dto.orgCode),
          eq(organizations.isDelete, false),
          eq(organizations.status, OrganizationStatus.Enable),
        ),
      });
      if (!delegateeUser) invalid("受托人不存在或未启用");
      if (clientId === undefined) invalid("必须指定应用");
      if (scope.kind === "client" && dto.clientId !== undefined && dto.clientId !== scope.clientId)
        invalid("不能管理其他应用的委托");
      if (!client) invalid("应用不存在或未启用");
      if (!organizationScope) invalid("组织不存在或未启用");
      const candidate = {
        delegatorUserId: owner.id,
        delegateeUserId: delegateeUser.id,
        clientId,
        organizationScopeId: organizationScope.id,
        startTime: dto.startTime,
        endTime: dto.endTime,
        status: ClientDelegationStatus.Enable,
        description: dto.description ?? null,
      };
      validateClientDelegationCandidate(candidate);
      await assertNoConflict(tx, candidate);
      const [row] = await tx.insert(delegations).values(candidate).returning();
      if (!row) throw new Error("Delegation insert returned no row");
      const result = toDelegationDetail(row, { delegatorUser: owner, delegateeUser, client, organizationScope });
      await audit(tx, "create", row.id, context, {
        changed: true,
        clientId,
        delegatorUsername: owner.username,
        delegateeUsername: dto.delegateeUsername,
        orgCode: dto.orgCode,
        startTime: dto.startTime,
        endTime: dto.endTime,
      });
      return { changed: true, result };
    });
  }
  async function update(
    id: number,
    input: DelegationUpdateInput,
    scope: DelegationWriteScope,
    context: DelegationCommandContext,
  ): Promise<{ changed: boolean; result: DelegationDetail }>;
  async function update(
    id: number,
    input: DelegationUpdateInput,
    scope: DelegationWriteScope,
    context: DelegationCommandContext,
    options: { includeDetail: false },
  ): Promise<{ changed: boolean }>;
  async function update(
    id: number,
    input: DelegationUpdateInput,
    scope: DelegationWriteScope,
    context: DelegationCommandContext,
    { includeDetail = true }: { includeDetail?: boolean } = {},
  ) {
    const dto = DelegationUpdateSchema.parse(input);
    if (scope.kind !== "all" && scope.kind !== "client" && scope.kind !== "delegator") invalid("此范围不允许管理委托");
    const withinScope = and(eq(delegations.id, id), scopePredicate(scope));
    return deps.db.transaction(async (tx) => {
      const locator = firstRow(
        await tx.select({ userId: delegations.delegatorUserId }).from(delegations).where(withinScope),
      );
      if (!locator) throw new ClientDelegationNotFoundError();
      const owner = firstRow(
        await tx
          .select(userSummary)
          .from(users)
          .where(and(eq(users.id, locator.userId), eq(users.isDelete, false)))
          .for("update"),
      );
      if (!owner) throw new UserNotFoundError("委托人不存在");
      const current = firstRow(await tx.select().from(delegations).where(withinScope).for("update"));
      if (!current) throw new ClientDelegationNotFoundError();
      if (current.delegatorUserId !== owner.id) throw new Error("Delegation lock owner changed");
      const patch = compactUpdate(dto);
      const fields = Object.keys(patch);
      let changed = false;
      let row = current;
      if (current.status === ClientDelegationStatus.Disable) {
        if (fields.length !== 1 || dto.status !== ClientDelegationStatus.Disable)
          throw new ClientDelegationEndedError();
      } else {
        if (!fields.length) invalid("更新参数不能为空");
        const candidate = { ...current, ...patch };
        validateClientDelegationCandidate(candidate);
        await assertNoConflict(tx, candidate, id);
        changed =
          candidate.startTime.getTime() !== current.startTime.getTime() ||
          candidate.endTime.getTime() !== current.endTime.getTime() ||
          candidate.status !== current.status ||
          candidate.description !== current.description;
        if (changed) {
          const [updated] = await tx.update(delegations).set(patch).where(eq(delegations.id, id)).returning();
          if (!updated) throw new Error("Locked delegation update affected no rows");
          row = updated;
        }
      }

      let result: DelegationDetail | undefined;
      if (includeDetail) {
        const { delegateeUser, client, organizationScope } = await readRelatedSummaries(tx, {
          delegatee: eq(users.id, row.delegateeUserId),
          client: eq(clients.id, row.clientId),
          organization: eq(organizations.id, row.organizationScopeId),
        });
        if (delegateeUser && client && organizationScope) {
          result = toDelegationDetail(row, { delegatorUser: owner, delegateeUser, client, organizationScope });
        }
      }
      if (changed || dto.status !== undefined) await audit(tx, "update", id, context, { patch: dto, changed });
      return includeDetail ? { changed, result } : { changed };
    });
  }
  async function search(input: DelegationSearchInput, scope: DelegationReadScope) {
    const query = DelegationSearchSchema.parse(input);
    const descendantOrg = alias(organizations, "delegation_search_descendant");
    return details(
      deps.db,
      and(
        scopePredicate(scope),
        query.clientIds === undefined ? undefined : inArray(delegations.clientId, query.clientIds),
        query.delegatorUsernames === undefined ? undefined : inArray(delegator.username, query.delegatorUsernames),
        query.delegateeUsernames === undefined ? undefined : inArray(delegatee.username, query.delegateeUsernames),
        query.statuses === undefined ? undefined : inArray(delegations.status, query.statuses),
        overlapsDelegationPeriod({ startTime: query.validTime, endTime: query.validTime }),
        overlapsDelegationPeriod(query),
        query.orgCodes === undefined
          ? undefined
          : exists(
              deps.db
                .select({ value: sql`1` })
                .from(organizationClosures)
                .innerJoin(descendantOrg, eq(descendantOrg.id, organizationClosures.descendantId))
                .where(
                  and(
                    eq(organizationClosures.ancestorId, delegations.organizationScopeId),
                    inArray(descendantOrg.orgCode, query.orgCodes),
                  ),
                ),
            ),
      ),
    );
  }
  async function selectUsers(query: DelegationSelectorQuery) {
    return deps.db
      .select({ id: users.id, username: users.username, name: users.name })
      .from(users)
      .where(
        and(
          query.purpose === "filter" ? undefined : and(eq(users.isDelete, false), eq(users.status, UserStatus.Enable)),
          query.search
            ? or(ilike(users.username, `%${query.search}%`), ilike(users.name, `%${query.search}%`))
            : undefined,
        ),
      )
      .orderBy(users.username)
      .limit(100);
  }
  async function selectClients(query: DelegationSelectorQuery) {
    return deps.db
      .select({ id: clients.id, clientCode: clients.clientCode, clientName: clients.clientName })
      .from(clients)
      .where(
        and(
          query.purpose === "filter"
            ? undefined
            : and(eq(clients.isDelete, false), eq(clients.status, ClientStatus.Enable)),
          query.search
            ? or(ilike(clients.clientCode, `%${query.search}%`), ilike(clients.clientName, `%${query.search}%`))
            : undefined,
        ),
      )
      .orderBy(clients.clientCode)
      .limit(100);
  }
  async function selectOrganizations(query: DelegationSelectorQuery) {
    return deps.db
      .select({ id: organizations.id, orgCode: organizations.orgCode, orgName: organizations.orgName })
      .from(organizations)
      .where(
        and(
          query.purpose === "filter"
            ? undefined
            : and(eq(organizations.isDelete, false), eq(organizations.status, OrganizationStatus.Enable)),
          query.search
            ? or(ilike(organizations.orgCode, `%${query.search}%`), ilike(organizations.orgName, `%${query.search}%`))
            : undefined,
        ),
      )
      .orderBy(organizations.orgCode)
      .limit(100);
  }
  return { create, update, search, selectUsers, selectClients, selectOrganizations };
}
export type DelegationService = ReturnType<typeof createDelegationService>;
