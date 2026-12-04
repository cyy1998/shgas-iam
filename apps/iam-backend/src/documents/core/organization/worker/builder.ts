import type { Database, DbClient } from "@backend/platform/db";
import { organizationClosures, organizations } from "@backend/platform/db/schema/public";
import { desc, eq } from "drizzle-orm";
import {
  type DocumentCustomAttributeDefinition,
  documentCustomAttributeFields,
  hasCustomAttributeValues,
  loadEnabledDocumentCustomAttributeDefinitions,
} from "../../custom-attributes";
import { type OrganizationDocument, OrganizationDocumentSchema } from "../schema";

export class OrganizationDocumentSourceIntegrityError extends Error {}

/** A transaction-bound reader; maintenance can reuse it within one complete read-only snapshot. */
export function createOrganizationDocumentSourceReader(db: DbClient) {
  let definitions: Promise<DocumentCustomAttributeDefinition[]> | undefined;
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
      if (ancestors.length !== target.level || target.level < 1 || target.level > 5)
        throw new OrganizationDocumentSourceIntegrityError("Incomplete Organization Search path");
      const pathIds: number[] = [];
      const path = ancestors.map(({ ancestor, depth }, index) => {
        if (
          !ancestor ||
          ancestor.level !== index + 1 ||
          depth !== target.level - index - 1 ||
          ancestor.parentId !== (pathIds.at(-1) ?? -1)
        ) {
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
      if (hasCustomAttributeValues(target.customAttributes)) {
        definitions ??= loadEnabledDocumentCustomAttributeDefinitions(db, ["organization"]);
      }
      const customAttributeFields = documentCustomAttributeFields(
        target.customAttributes,
        definitions === undefined ? [] : await definitions,
      );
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
