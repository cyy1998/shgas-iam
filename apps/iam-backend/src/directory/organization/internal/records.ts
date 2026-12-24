import {
  type Organization,
  OrganizationCodeExistsError,
  type OrganizationCreateDto,
  OrganizationNotFoundError,
  type OrganizationUpdateDto,
} from "@backend/directory/domain/organization";
import type { Database, SqlSession } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { compactUpdate, firstRow } from "@backend/platform/db/query-utils";
import {
  ORGANIZATION_CODE_UNIQUE_INDEX,
  organizationClosures,
  organizations,
} from "@backend/platform/db/schema/public";
import { getChildOrganizationLevel, OrganizationStatus } from "@iam/contracts-core";
import type { CustomAttributeValues } from "@iam/contracts-core/custom-attributes";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

type OrganizationCreateValues = OrganizationCreateDto & { customAttributes?: CustomAttributeValues };
type OrganizationUpdateValues = OrganizationUpdateDto & { customAttributes?: CustomAttributeValues };
type OrganizationRecord = Organization & { customAttributes?: CustomAttributeValues };
type OrganizationWithRelations = OrganizationRecord & {
  parent: OrganizationRecord | null;
  children: OrganizationRecord[];
};

export async function lockEnabledOrganization(db: Pick<SqlSession, "select">, id: number) {
  const [organization] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(
      and(
        eq(organizations.id, id),
        eq(organizations.isDelete, false),
        eq(organizations.status, OrganizationStatus.Enable),
      ),
    )
    .for("key share");
  if (!organization) throw new OrganizationNotFoundError("组织不存在或未启用");
}

export async function findEnabledOrganizationByCode(db: Pick<SqlSession, "select">, orgCode: string) {
  return firstRow(
    await db
      .select()
      .from(organizations)
      .where(
        and(
          eq(organizations.orgCode, orgCode),
          eq(organizations.status, OrganizationStatus.Enable),
          eq(organizations.isDelete, false),
        ),
      )
      .limit(1),
  );
}

export async function findOrganizationIdByCode(
  db: Pick<SqlSession, "select">,
  orgCode: string,
  { enabledOnly = false }: { enabledOnly?: boolean } = {},
) {
  return firstRow(
    await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(
        and(
          eq(organizations.orgCode, orgCode),
          eq(organizations.isDelete, false),
          enabledOnly ? eq(organizations.status, OrganizationStatus.Enable) : undefined,
        ),
      )
      .limit(1),
  );
}

export async function findOrganizationByCodeIncludingDisabled(
  db: Pick<SqlSession, "select">,
  orgCode: string,
  organizationIds?: readonly number[],
) {
  return firstRow(
    await db
      .select()
      .from(organizations)
      .where(
        and(
          eq(organizations.orgCode, orgCode),
          eq(organizations.isDelete, false),
          organizationIds ? inArray(organizations.id, organizationIds) : undefined,
        ),
      )
      .limit(1),
  );
}

type OrganizationAncestorPathRow = Pick<
  Organization,
  "id" | "orgCode" | "orgName" | "orgType" | "status" | "level" | "parentId" | "isVirtual" | "isEntity" | "isDelete"
> & { depth: number };

export async function loadOrganizationAncestorPaths(
  db: Pick<SqlSession, "select">,
  descendantIds: readonly number[],
  { includeDeletedAncestors = false }: { includeDeletedAncestors?: boolean } = {},
) {
  const paths = new Map<number, OrganizationAncestorPathRow[]>();
  if (descendantIds.length === 0) return paths;
  const rows = await db
    .select({
      descendantId: organizationClosures.descendantId,
      depth: organizationClosures.depth,
      id: organizations.id,
      orgCode: organizations.orgCode,
      orgName: organizations.orgName,
      orgType: organizations.orgType,
      status: organizations.status,
      level: organizations.level,
      parentId: organizations.parentId,
      isVirtual: organizations.isVirtual,
      isEntity: organizations.isEntity,
      isDelete: organizations.isDelete,
    })
    .from(organizationClosures)
    .innerJoin(organizations, eq(organizationClosures.ancestorId, organizations.id))
    .where(
      and(
        inArray(organizationClosures.descendantId, [...new Set(descendantIds)]),
        includeDeletedAncestors ? undefined : eq(organizations.isDelete, false),
      ),
    )
    .orderBy(desc(organizationClosures.depth), asc(organizations.id));
  for (const { descendantId, ...node } of rows) {
    const path = paths.get(descendantId) ?? [];
    path.push(node);
    paths.set(descendantId, path);
  }
  return paths;
}

export function createOrganizationRecords(db: Database | SqlSession) {
  async function write<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const detail = extractPostgresError(error);
      if (detail?.code === "23505" && detail.constraint === ORGANIZATION_CODE_UNIQUE_INDEX) {
        throw new OrganizationCodeExistsError();
      }
      throw error;
    }
  }
  function updateByCode(orgCode: string, data: OrganizationUpdateValues) {
    return db
      .update(organizations)
      .set(compactUpdate(data))
      .where(and(eq(organizations.orgCode, orgCode), eq(organizations.isDelete, false)));
  }

  return {
    findEnabledOrganizationByCode: (orgCode: string) => findEnabledOrganizationByCode(db, orgCode),
    findOrganizationByCodeIncludingDisabled: (orgCode: string) => findOrganizationByCodeIncludingDisabled(db, orgCode),
    findOrganizationIdByCode: (orgCode: string) => findOrganizationIdByCode(db, orgCode),
    async setOrganization(organizationCreateDto: OrganizationCreateValues, parentOrganization: Organization | null) {
      const { parentCode, ...org } = organizationCreateDto;
      if (parentCode) {
        if (!parentOrganization) throw new OrganizationNotFoundError("父组织不存在或未启用");
        await lockEnabledOrganization(db, parentOrganization.id);
      }
      const newOrganization = await write(async () => firstRow(await db.insert(organizations).values(org).returning()));
      if (newOrganization === null) throw new Error("Organization insert returned no row");
      const path = `${parentOrganization ? parentOrganization.path : ""}/${newOrganization.id}`;
      const level = getChildOrganizationLevel(parentOrganization?.level ?? null);
      const updatedOrganization = firstRow(
        await db
          .update(organizations)
          .set({
            path,
            level,
            parentId: parentOrganization?.id ?? -1,
          })
          .where(
            and(
              eq(organizations.id, newOrganization.id),
              eq(organizations.status, OrganizationStatus.Enable),
              eq(organizations.isDelete, false),
            ),
          )
          .returning(),
      );
      if (updatedOrganization === null) throw new Error("Organization initialization returned no row");

      const id = updatedOrganization.id;
      if (parentOrganization === null) {
        await db
          .insert(organizationClosures)
          .values({ ancestorId: id, descendantId: id, depth: 0 })
          .onConflictDoNothing();
      } else {
        await db.execute(sql`
          insert into ${organizationClosures} (ancestor_id, descendant_id, depth)
          select ${organizationClosures.ancestorId}, ${id}::integer, ${organizationClosures.depth} + 1
          from ${organizationClosures}
          where ${organizationClosures.descendantId} = ${parentOrganization.id}
          union all select ${id}::integer, ${id}::integer, 0
          on conflict do nothing
        `);
      }
      return { ...updatedOrganization, parent: parentOrganization, children: [] };
    },
    async getOrganizationByCodeIncludingDisabled(orgCode: string, organizationIds?: readonly number[]) {
      const row = await findOrganizationByCodeIncludingDisabled(db, orgCode, organizationIds);
      return row === null
        ? null
        : firstRow(await attachOrganizationRelations([row], db, { activeChildrenOnly: true, organizationIds }));
    },
    async updateOrganizationByCode(orgCode: string, data: OrganizationUpdateValues) {
      return write(async () => firstRow(await updateByCode(orgCode, data).returning()));
    },
    async updateOrganizationByCodeReturningId(orgCode: string, data: OrganizationUpdateValues) {
      return write(async () => firstRow(await updateByCode(orgCode, data).returning({ id: organizations.id })));
    },
  };
}

export type OrganizationRecords = ReturnType<typeof createOrganizationRecords>;

export async function attachOrganizationRelations(
  rows: OrganizationRecord[],
  tx: Database | SqlSession,
  options: {
    activeChildrenOnly?: boolean;
    organizationIds?: readonly number[];
  } = {},
): Promise<OrganizationWithRelations[]> {
  if (rows.length === 0) {
    return [];
  }

  const parentIds = [...new Set(rows.map((row) => row.parentId).filter((id) => id > 0))];
  const rowIds = rows.map((row) => row.id);

  const [parents, children] = await Promise.all([
    parentIds.length === 0
      ? Promise.resolve([])
      : tx.select().from(organizations).where(inArray(organizations.id, parentIds)),
    tx
      .select()
      .from(organizations)
      .where(
        and(
          inArray(organizations.parentId, rowIds),
          options.activeChildrenOnly ? eq(organizations.isDelete, false) : undefined,
          options.organizationIds ? inArray(organizations.id, options.organizationIds) : undefined,
        ),
      ),
  ]);

  const parentMap = new Map(parents.map((parent) => [parent.id, parent]));
  const childrenMap = new Map<number, OrganizationRecord[]>();
  for (const child of children) {
    const orgChildren = childrenMap.get(child.parentId) ?? [];
    orgChildren.push(child);
    childrenMap.set(child.parentId, orgChildren);
  }

  return rows.map((row) => ({
    ...row,
    parent: parentMap.get(row.parentId) ?? null,
    children: childrenMap.get(row.id) ?? [],
  }));
}
