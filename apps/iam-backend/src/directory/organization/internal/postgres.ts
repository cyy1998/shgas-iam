import type { Organization } from "@backend/directory/domain/organization";
import type { Database, SqlSession } from "@backend/platform/db";
import { firstRow, ilikeContainsIf, inArrayIf } from "@backend/platform/db/query-utils";
import {
  clientDelegations,
  employments,
  organizationClosures,
  organizations,
} from "@backend/platform/db/schema/public";
import { ClientDelegationStatus, OPEN_EMPLOYMENT_STATUSES } from "@iam/contracts-core";
import { and, count, eq, exists, gt, inArray, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type {
  AdminOrganizationReadScope,
  OrganizationPaginationQueryDto,
  OrganizationPathNode,
  OrganizationSelectorNode,
  OrganizationSelectorQueryDto,
} from "../admin-schema";
import { attachOrganizationRelations, createOrganizationRecords, loadOrganizationAncestorPaths } from "./records";

export function createOrganizationRepository(db: Database | SqlSession) {
  const records = createOrganizationRecords(db);
  function openEmploymentsInSubtree(organizationId: number) {
    return db
      .select({ id: employments.id })
      .from(organizationClosures)
      .innerJoin(employments, eq(employments.orgId, organizationClosures.descendantId))
      .where(
        and(
          eq(organizationClosures.ancestorId, organizationId),
          eq(employments.isDelete, false),
          inArray(employments.status, OPEN_EMPLOYMENT_STATUSES),
        ),
      );
  }
  return {
    ...records,
    async lockOrganizationByCode(orgCode: string, purpose: "edit" | "delete" = "delete") {
      return firstRow(
        await db
          .select()
          .from(organizations)
          .where(and(eq(organizations.orgCode, orgCode), eq(organizations.isDelete, false)))
          .for(purpose === "edit" ? "no key update" : "update"),
      );
    },
    async listOrgChildrenByParentCode(
      parentOrgCode: string | null,
      pageNum: number,
      pageSize: number,
      scope?: AdminOrganizationReadScope,
    ) {
      const parentId = parentOrgCode === null ? -1 : await findScopedParentId(db, parentOrgCode, scope);
      if (parentId === null) return { rows: [], total: 0 };

      const where = and(
        eq(organizations.isDelete, false),
        eq(organizations.parentId, parentId),
        scope
          ? inArray(organizations.id, parentOrgCode === null ? scope.rootOrganizationIds : scope.organizationIds)
          : undefined,
      );
      const [rows, totalRows] = await Promise.all([
        db
          .select()
          .from(organizations)
          .where(where)
          .orderBy(organizations.orderNum, organizations.id)
          .limit(pageSize)
          .offset((pageNum - 1) * pageSize),
        db.select({ value: count() }).from(organizations).where(where),
      ]);
      const total = firstRow(totalRows)?.value ?? 0;

      const countMap = await countVisibleChildren(
        db,
        rows.map((row) => row.id),
        scope,
      );

      return {
        rows: rows.map((r) => ({
          ...r,
          childCount: countMap.get(r.id) ?? 0,
        })),
        total,
      };
    },
    getOrganizationByCodeForAdmin(orgCode: string, scope?: AdminOrganizationReadScope) {
      return records.getOrganizationByCodeIncludingDisabled(orgCode, scope?.organizationIds);
    },
    async searchOrganizationsForAdmin(query: OrganizationPaginationQueryDto, scope?: AdminOrganizationReadScope) {
      const { fuzzyConditions, exactConditions } = query.conditions;
      const parent = alias(organizations, "admin_parent");
      const ancestor = alias(organizations, "admin_ancestor");

      const rows = await db
        .select()
        .from(organizations)
        .where(
          and(
            eq(organizations.isDelete, false),
            scope ? inArray(organizations.id, scope.organizationIds) : undefined,
            exactConditions.orgType ? eq(organizations.orgType, exactConditions.orgType) : undefined,
            exactConditions.status !== undefined ? eq(organizations.status, exactConditions.status) : undefined,
            exactConditions.parentOrgCode
              ? exists(
                  db
                    .select({ value: sql`1` })
                    .from(parent)
                    .where(
                      and(eq(parent.id, organizations.parentId), eq(parent.orgCode, exactConditions.parentOrgCode)),
                    ),
                )
              : undefined,
            exactConditions.ancestorOrgCode
              ? exists(
                  db
                    .select({ value: sql`1` })
                    .from(organizationClosures)
                    .innerJoin(ancestor, eq(organizationClosures.ancestorId, ancestor.id))
                    .where(
                      and(
                        eq(organizationClosures.descendantId, organizations.id),
                        gt(organizationClosures.depth, 0),
                        eq(ancestor.orgCode, exactConditions.ancestorOrgCode),
                      ),
                    ),
                )
              : undefined,
            fuzzyConditions.text
              ? or(
                  ilikeContainsIf(organizations.orgCode, fuzzyConditions.text),
                  ilikeContainsIf(organizations.orgName, fuzzyConditions.text),
                )
              : undefined,
          ),
        )
        .orderBy(organizations.level, organizations.orderNum, organizations.id);

      return await attachOrganizationRelations(rows, db, {
        activeChildrenOnly: true,
        organizationIds: scope?.organizationIds,
      });
    },
    async getOrganizationSelectorNodesForAdmin(
      query: OrganizationSelectorQueryDto,
      scope?: AdminOrganizationReadScope,
    ) {
      const parentId =
        query.parentOrgCode == null ? undefined : await findScopedParentId(db, query.parentOrgCode, scope);
      if (parentId === null) return [];

      const rows = await db
        .select()
        .from(organizations)
        .where(
          and(
            eq(organizations.isDelete, false),
            scope ? inArray(organizations.id, scope.organizationIds) : undefined,
            parentId !== undefined
              ? eq(organizations.parentId, parentId)
              : query.text === undefined && query.orgCode === undefined
                ? scope
                  ? inArray(organizations.id, scope.rootOrganizationIds)
                  : eq(organizations.parentId, -1)
                : undefined,
            query.orgCode === undefined ? undefined : eq(organizations.orgCode, query.orgCode),
            inArrayIf(organizations.status, query.visibleStatuses),
            query.text === undefined
              ? undefined
              : or(
                  ilikeContainsIf(organizations.orgCode, query.text),
                  ilikeContainsIf(organizations.orgName, query.text),
                ),
          ),
        )
        .orderBy(organizations.level, organizations.orderNum, organizations.id)
        .limit(query.pageSize);

      return await attachSelectorNodeContext(rows, query, db, scope);
    },
    async softDeleteOrganizationByCode(orgCode: string) {
      return firstRow(
        await db
          .update(organizations)
          .set({ isDelete: true })
          .where(and(eq(organizations.orgCode, orgCode), eq(organizations.isDelete, false)))
          .returning(),
      );
    },
    async hasOpenDelegationsByOrganizationId(organizationId: number) {
      const rows = await db
        .select({ id: clientDelegations.id })
        .from(clientDelegations)
        .where(
          and(
            eq(clientDelegations.organizationScopeId, organizationId),
            ne(clientDelegations.status, ClientDelegationStatus.Disable),
          ),
        )
        .limit(1);
      return rows.length > 0;
    },
    async hasOpenEmploymentsInSubtree(organizationId: number) {
      return (await openEmploymentsInSubtree(organizationId).limit(1)).length > 0;
    },
    async getDeletionBlockers(organizationId: number) {
      const activeChildren = db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.parentId, organizationId), eq(organizations.isDelete, false)));
      const [blockers] = await db
        .select({
          hasActiveChildren: exists(activeChildren).mapWith(Boolean),
          hasOpenEmployments: exists(openEmploymentsInSubtree(organizationId)).mapWith(Boolean),
        })
        .from(sql`(select 1) as probe`);
      if (!blockers) throw new Error("Organization deletion blockers returned no row");
      return blockers;
    },
    async countOpenEmploymentsByOrgCode(orgCode: string) {
      const ancestor = alias(organizations, "employment_org_count_ancestor");
      const rows = await db
        .select({ value: count() })
        .from(employments)
        .where(
          and(
            eq(employments.isDelete, false),
            inArray(employments.status, OPEN_EMPLOYMENT_STATUSES),
            exists(
              db
                .select({ value: sql`1` })
                .from(organizationClosures)
                .innerJoin(ancestor, eq(organizationClosures.ancestorId, ancestor.id))
                .where(
                  and(
                    eq(organizationClosures.descendantId, employments.orgId),
                    eq(ancestor.orgCode, orgCode),
                    eq(ancestor.isDelete, false),
                  ),
                ),
            ),
          ),
        );
      return firstRow(rows)?.value ?? 0;
    },
  };
}

export type OrganizationRepository = ReturnType<typeof createOrganizationRepository>;

function toPathText(fullPath: OrganizationPathNode[]) {
  return fullPath.map((node) => node.orgName).join(" / ");
}

async function findScopedParentId(
  db: Pick<SqlSession, "select">,
  parentOrgCode: string,
  scope?: AdminOrganizationReadScope,
) {
  const [parent] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(
      and(
        eq(organizations.orgCode, parentOrgCode),
        eq(organizations.isDelete, false),
        inArrayIf(organizations.id, scope?.organizationIds),
      ),
    )
    .limit(1);
  return parent?.id ?? null;
}

async function countVisibleChildren(
  db: Pick<SqlSession, "select">,
  parentIds: number[],
  scope?: AdminOrganizationReadScope,
  visibleStatuses?: OrganizationSelectorQueryDto["visibleStatuses"],
) {
  if (parentIds.length === 0) return new Map<number, number>();
  const rows = await db
    .select({ parentId: organizations.parentId, value: count() })
    .from(organizations)
    .where(
      and(
        eq(organizations.isDelete, false),
        inArray(organizations.parentId, parentIds),
        inArrayIf(organizations.id, scope?.organizationIds),
        inArrayIf(organizations.status, visibleStatuses),
      ),
    )
    .groupBy(organizations.parentId);
  return new Map(rows.map((row) => [row.parentId, row.value]));
}

function isSelectable(
  row: Organization,
  query: Pick<OrganizationSelectorQueryDto, "selectableOrgTypes" | "selectableStatuses">,
) {
  return (
    (query.selectableOrgTypes === undefined || query.selectableOrgTypes.includes(row.orgType)) &&
    (query.selectableStatuses === undefined || query.selectableStatuses.includes(row.status))
  );
}

async function attachSelectorNodeContext(
  rows: Organization[],
  query: Pick<OrganizationSelectorQueryDto, "selectableOrgTypes" | "selectableStatuses" | "visibleStatuses">,
  tx: Database | SqlSession,
  scope?: AdminOrganizationReadScope,
): Promise<OrganizationSelectorNode[]> {
  if (rows.length === 0) {
    return [];
  }

  const rowIds = rows.map((row) => row.id);
  const [childrenCountMap, paths] = await Promise.all([
    countVisibleChildren(tx, rowIds, scope, query.visibleStatuses),
    loadOrganizationAncestorPaths(tx, rowIds),
  ]);

  return rows.map((row) => {
    const fullPath = (paths.get(row.id) ?? [])
      .sort((a, b) => a.level - b.level || a.id - b.id)
      .map(({ id, orgCode, orgName, orgType, status, level, parentId }, pathIndex) => ({
        id,
        orgCode,
        orgName,
        orgType,
        status,
        level,
        parentId,
        pathIndex,
      }));

    return {
      id: row.id,
      orgCode: row.orgCode,
      orgName: row.orgName,
      orgType: row.orgType,
      status: row.status,
      level: row.level,
      parentId: row.parentId,
      isLeaf: (childrenCountMap.get(row.id) ?? 0) === 0,
      fullPath,
      pathText: toPathText(fullPath),
      selectable: isSelectable(row, query),
    };
  });
}
