import {
  type Organization,
  OrganizationCodeExistsError,
  type OrganizationCreateDto,
  type OrganizationUpdateDto,
} from "@backend/directory/domain/organization";
import type { Database } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { compactUpdate, firstRow } from "@backend/platform/db/query-utils";
import { organizationClosures, organizations } from "@backend/platform/db/schema/public";
import type { SqlSession } from "@backend/platform/unit-of-work";
import { getChildOrganizationLevel, OrganizationStatus } from "@iam/contracts-core";
import type { CustomAttributeValues } from "@iam/contracts-core/custom-attributes";
import { and, eq, inArray } from "drizzle-orm";

type OrganizationCreateValues = OrganizationCreateDto & { customAttributes?: CustomAttributeValues };
type OrganizationUpdateValues = OrganizationUpdateDto & { customAttributes?: CustomAttributeValues };
type OrganizationRecord = Organization & { customAttributes?: CustomAttributeValues };
type OrganizationWithRelations = OrganizationRecord & {
  parent: OrganizationRecord | null;
  children: OrganizationRecord[];
};

export async function readEnabledOrganizationByCode(db: Database | SqlSession, orgCode: string) {
  const rows = await db
    .select()
    .from(organizations)
    .where(
      and(
        eq(organizations.orgCode, orgCode),
        eq(organizations.status, OrganizationStatus.Enable),
        eq(organizations.isDelete, false),
      ),
    )
    .limit(1);
  return firstRow(await attachOrganizationRelations(rows, db)) ?? null;
}

export function createOrganizationRecords(db: Database | SqlSession) {
  async function write<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const detail = extractPostgresError(error);
      if (
        detail?.code === "23505" &&
        (detail.constraint === "organization_org_code_unique" || detail.constraint === "organization_org_code_key")
      ) {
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
    async getAnyOrganizationByCode(orgCode: string) {
      return firstRow(await db.select().from(organizations).where(eq(organizations.orgCode, orgCode)).limit(1));
    },
    getOrganizationByCode: (orgCode: string) => readEnabledOrganizationByCode(db, orgCode),
    async setOrganization(organizationCreateDto: OrganizationCreateValues, parentOrganization: Organization | null) {
      const { parentCode, ...org } = organizationCreateDto;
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

      const parentAncestors =
        parentOrganization === null
          ? []
          : await db
              .select({
                ancestorId: organizationClosures.ancestorId,
                depth: organizationClosures.depth,
              })
              .from(organizationClosures)
              .where(eq(organizationClosures.descendantId, parentOrganization.id));

      const closureRelations = parentAncestors.map((rel) => ({
        ancestorId: rel.ancestorId,
        descendantId: newOrganization.id,
        depth: rel.depth + 1,
      }));
      closureRelations.push({
        ancestorId: newOrganization.id,
        descendantId: newOrganization.id,
        depth: 0,
      });

      await db.insert(organizationClosures).values(closureRelations).onConflictDoNothing();
      return firstRow(await attachOrganizationRelations([updatedOrganization], db))!;
    },
    async getOrganizationByCodeIncludingDisabled(orgCode: string, organizationIds?: readonly number[]) {
      const rows = await db
        .select()
        .from(organizations)
        .where(
          and(
            eq(organizations.orgCode, orgCode),
            eq(organizations.isDelete, false),
            organizationIds ? inArray(organizations.id, organizationIds) : undefined,
          ),
        )
        .limit(1);
      return (
        firstRow(
          await attachOrganizationRelations(rows, db, {
            activeChildrenOnly: true,
            organizationIds,
          }),
        ) ?? null
      );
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
