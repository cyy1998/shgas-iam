import { lockEnabledOrganization } from "@backend/directory/organization/internal-queries";
import type { DbClient, DbTransaction } from "@backend/platform/db";
import { firstRow } from "@backend/platform/db/query-utils";
import {
  clients,
  clientDelegations as delegations,
  organizationClosures,
  organizations,
  users,
} from "@backend/platform/db/schema/public";
import { ClientDelegationStatus, ClientStatus, OrganizationStatus, UserStatus } from "@iam/contracts-core";
import type { DelegationSearchInput } from "@iam/contracts-core/delegation";
import { and, desc, eq, exists, getTableColumns, gte, ilike, inArray, lte, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  createDelegationCore,
  type DelegationAuditEvent,
  type DelegationReadScope,
  type DelegationRestriction,
  type DelegationSelectorQuery,
  type DelegationTransaction,
  prepareDelegationSearch,
} from "./internal/delegation-core";

export type {
  DelegationAuditEvent,
  DelegationCommandContext,
  DelegationReadScope,
  DelegationSelectorQuery,
  DelegationWriteScope,
} from "./internal/delegation-core";

export interface DelegationServiceDependencies {
  db: DbClient;
  recordAudit: (tx: DbTransaction, event: DelegationAuditEvent) => Promise<void>;
}

function scopePredicate(restriction: DelegationRestriction) {
  return restriction && eq(delegations[restriction.field], restriction.value);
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

async function details(db: DbClient, where: ReturnType<typeof and>) {
  return db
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
}

function overlapsDelegationPeriod({ startTime, endTime }: { startTime?: Date; endTime?: Date }) {
  return and(
    startTime === undefined ? undefined : gte(delegations.endTime, startTime),
    endTime === undefined ? undefined : lte(delegations.startTime, endTime),
  );
}

function bindTransaction(
  tx: DbTransaction,
  recordAudit: DelegationServiceDependencies["recordAudit"],
): DelegationTransaction {
  return {
    async lockOwner(key) {
      const ownerFilter = "id" in key ? eq(users.id, key.id) : eq(users.username, key.username);
      return firstRow(
        await tx
          .select({ ...userSummary, status: users.status })
          .from(users)
          .where(and(ownerFilter, eq(users.isDelete, false)))
          .for("update"),
      );
    },
    readEnabledReferences({ delegateeUsername, clientId, orgCode }) {
      return readRelatedSummaries(tx, {
        delegatee: and(
          eq(users.username, delegateeUsername),
          eq(users.isDelete, false),
          eq(users.status, UserStatus.Enable),
        ),
        client:
          clientId === undefined
            ? sql`false`
            : and(eq(clients.id, clientId), eq(clients.isDelete, false), eq(clients.status, ClientStatus.Enable)),
        organization: and(
          eq(organizations.orgCode, orgCode),
          eq(organizations.isDelete, false),
          eq(organizations.status, OrganizationStatus.Enable),
        ),
      });
    },
    readReferences(row) {
      return readRelatedSummaries(tx, {
        delegatee: eq(users.id, row.delegateeUserId),
        client: eq(clients.id, row.clientId),
        organization: eq(organizations.id, row.organizationScopeId),
      });
    },
    async locateOwner(id, restriction) {
      const [locator] = await tx
        .select({ userId: delegations.delegatorUserId })
        .from(delegations)
        .where(and(eq(delegations.id, id), scopePredicate(restriction)));
      return locator?.userId ?? null;
    },
    async lockDelegation(id, restriction) {
      return firstRow(
        await tx
          .select()
          .from(delegations)
          .where(and(eq(delegations.id, id), scopePredicate(restriction)))
          .for("update"),
      );
    },
    async readOpenPeriods(candidate, excludeId) {
      return tx
        .select({ startTime: delegations.startTime, endTime: delegations.endTime })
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
                tx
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
    },
    async insert(candidate) {
      await lockEnabledOrganization(tx, candidate.organizationScopeId);
      const [row] = await tx.insert(delegations).values(candidate).returning();
      if (!row) throw new Error("Delegation insert returned no row");
      return row;
    },
    async update(id, patch) {
      const [updated] = await tx.update(delegations).set(patch).where(eq(delegations.id, id)).returning();
      if (!updated) throw new Error("Locked delegation update affected no rows");
      return updated;
    },
    recordAudit: (event) => recordAudit(tx, event),
  };
}

export function createDelegationService({ db, recordAudit }: DelegationServiceDependencies) {
  const core = createDelegationCore({
    transaction: (run) => db.transaction((tx) => run(bindTransaction(tx, recordAudit))),
  });
  async function search(input: DelegationSearchInput, scope: DelegationReadScope) {
    const { query, restriction, includes, project } = prepareDelegationSearch(input, scope);
    const descendantOrg = alias(organizations, "delegation_search_descendant");
    const rows = await details(
      db,
      and(
        scopePredicate(restriction),
        query.clientIds === undefined ? undefined : inArray(delegations.clientId, query.clientIds),
        query.delegatorUsernames === undefined ? undefined : inArray(delegator.username, query.delegatorUsernames),
        query.delegateeUsernames === undefined ? undefined : inArray(delegatee.username, query.delegateeUsernames),
        query.statuses === undefined ? undefined : inArray(delegations.status, query.statuses),
        overlapsDelegationPeriod({ startTime: query.validTime, endTime: query.validTime }),
        overlapsDelegationPeriod(query),
        query.orgCodes === undefined
          ? undefined
          : exists(
              db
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
    return rows.filter(includes).map(project);
  }
  async function selectUsers(query: DelegationSelectorQuery) {
    return db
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
    return db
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
    return db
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
  return { ...core, search, selectUsers, selectClients, selectOrganizations };
}
export type DelegationService = ReturnType<typeof createDelegationService>;
