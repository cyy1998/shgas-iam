import type { Database, DbClient } from "@backend/platform/db";
import { organizationClosures, organizations } from "@backend/platform/db/schema/public";
import { desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  type DocumentCustomAttributeDefinition,
  documentCustomAttributeFields,
  hasCustomAttributeValues,
  loadEnabledDocumentCustomAttributeDefinitions,
} from "../../custom-attributes";
import { isOrganizationPathNodeInOrder } from "../../organization-path";
import { type OrganizationDocument, OrganizationDocumentSchema } from "../schema";

export class OrganizationDocumentSourceIntegrityError extends Error {}

export type OrganizationDocumentSourceReadResult =
  | { readonly status: "built"; readonly document: OrganizationDocument | null }
  | { readonly status: "failed"; readonly error: OrganizationDocumentSourceIntegrityError | z.ZodError };

type OrganizationRow = typeof organizations.$inferSelect;
type OrganizationAncestorRow = { readonly ancestor: OrganizationRow | null; readonly depth: number };

const SQL_READ_BATCH_SIZE = 1_000;

/** A transaction-bound reader; maintenance can reuse it within one complete read-only snapshot. */
export function createOrganizationDocumentSourceReader(db: DbClient) {
  let definitions: Promise<DocumentCustomAttributeDefinition[]> | undefined;

  async function assembleDocument(
    target: OrganizationRow | undefined,
    ancestors: readonly OrganizationAncestorRow[],
    signal?: AbortSignal,
  ): Promise<OrganizationDocument | null> {
    if (!target) throw new OrganizationDocumentSourceIntegrityError("Organization Document source is missing");
    if (target.isDelete) return null;
    if (ancestors.length !== target.level || target.level < 1 || target.level > 5)
      throw new OrganizationDocumentSourceIntegrityError("Incomplete Organization Search path");
    const pathIds: number[] = [];
    const path = ancestors.map(({ ancestor, depth }, index) => {
      if (!ancestor || !isOrganizationPathNodeInOrder(ancestor, depth, index, target.level, pathIds.at(-1))) {
        throw new OrganizationDocumentSourceIntegrityError("Inconsistent Organization Search path");
      }
      pathIds.push(ancestor.id);
      if (ancestor.path !== `/${pathIds.join("/")}`)
        throw new OrganizationDocumentSourceIntegrityError("Inconsistent Organization Search source path");
      return {
        code: ancestor.orgCode,
        name: ancestor.orgName,
        type: ancestor.orgType,
        level: ancestor.level,
        distanceToTarget: depth,
      };
    });
    if (pathIds.at(-1) !== target.id)
      throw new OrganizationDocumentSourceIntegrityError("Organization Search path does not end at target");
    let customAttributeFields: ReturnType<typeof documentCustomAttributeFields> = {};
    if (hasCustomAttributeValues(target.customAttributes)) {
      definitions ??= loadEnabledDocumentCustomAttributeDefinitions(db, ["organization"]);
      customAttributeFields = documentCustomAttributeFields(target.customAttributes, await definitions);
    }
    signal?.throwIfAborted();
    return OrganizationDocumentSchema.parse({
      code: target.orgCode,
      name: target.orgName,
      type: target.orgType,
      status: target.status,
      level: target.level,
      isVirtual: target.isVirtual,
      isEntity: target.isEntity,
      path,
      ...customAttributeFields,
    });
  }

  return {
    async readDocument(organizationId: number, signal?: AbortSignal): Promise<OrganizationDocument | null> {
      signal?.throwIfAborted();
      const [target] = await db.select().from(organizations).where(eq(organizations.id, organizationId));
      signal?.throwIfAborted();
      if (!target) throw new OrganizationDocumentSourceIntegrityError("Organization Document source is missing");
      if (target.isDelete) return null;
      const ancestors = await db
        .select({ ancestor: organizations, depth: organizationClosures.depth })
        .from(organizationClosures)
        .leftJoin(organizations, eq(organizationClosures.ancestorId, organizations.id))
        .where(eq(organizationClosures.descendantId, organizationId))
        .orderBy(desc(organizationClosures.depth));
      signal?.throwIfAborted();
      return await assembleDocument(target, ancestors, signal);
    },

    async readDocuments(
      organizationIds: readonly number[],
      signal?: AbortSignal,
    ): Promise<Map<number, OrganizationDocumentSourceReadResult>> {
      signal?.throwIfAborted();
      const uniqueIds = [...new Set(organizationIds)];
      const results = new Map<number, OrganizationDocumentSourceReadResult>();
      if (!uniqueIds.length) return results;

      const targetById = new Map<number, OrganizationRow>();
      for (let offset = 0; offset < uniqueIds.length; offset += SQL_READ_BATCH_SIZE) {
        const batch = uniqueIds.slice(offset, offset + SQL_READ_BATCH_SIZE);
        const rows = await db.select().from(organizations).where(inArray(organizations.id, batch));
        signal?.throwIfAborted();
        for (const row of rows) targetById.set(row.id, row);
      }

      const nonDeletedIds = uniqueIds.filter((id) => {
        const target = targetById.get(id);
        return target !== undefined && !target.isDelete;
      });
      const ancestorsByDescendantId = new Map<number, OrganizationAncestorRow[]>();
      for (let offset = 0; offset < nonDeletedIds.length; offset += SQL_READ_BATCH_SIZE) {
        const batch = nonDeletedIds.slice(offset, offset + SQL_READ_BATCH_SIZE);
        const rows = await db
          .select({
            descendantId: organizationClosures.descendantId,
            ancestor: organizations,
            depth: organizationClosures.depth,
          })
          .from(organizationClosures)
          .leftJoin(organizations, eq(organizationClosures.ancestorId, organizations.id))
          .where(inArray(organizationClosures.descendantId, batch))
          .orderBy(desc(organizationClosures.depth));
        signal?.throwIfAborted();
        for (const { descendantId, ancestor, depth } of rows) {
          const list = ancestorsByDescendantId.get(descendantId);
          if (list) list.push({ ancestor, depth });
          else ancestorsByDescendantId.set(descendantId, [{ ancestor, depth }]);
        }
      }

      for (const id of uniqueIds) {
        try {
          const document = await assembleDocument(targetById.get(id), ancestorsByDescendantId.get(id) ?? [], signal);
          results.set(id, { status: "built", document });
        } catch (error) {
          if (!(error instanceof OrganizationDocumentSourceIntegrityError) && !(error instanceof z.ZodError))
            throw error;
          results.set(id, { status: "failed", error });
        }
      }
      return results;
    },
  };
}

export async function readOrganizationDocumentSourceSnapshot(db: Database, organizationId: number) {
  return await db.transaction(
    async (tx) => await createOrganizationDocumentSourceReader(tx).readDocument(organizationId),
    {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    },
  );
}
