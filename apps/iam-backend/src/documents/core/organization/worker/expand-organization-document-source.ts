import type { DbTransaction } from "@backend/platform/db";
import { organizationClosures, organizations } from "@backend/platform/db/schema/public";
import { and, asc, eq } from "drizzle-orm";
import { customAttributeKeyExists } from "../../custom-attributes";
import type { OrganizationDocumentSource } from "../producer";

export async function expandOrganizationDocumentSource(
  tx: DbTransaction,
  source: OrganizationDocumentSource,
): Promise<readonly number[]> {
  if ("attributeCode" in source) {
    const targets = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(
        and(
          eq(organizations.isDelete, false),
          customAttributeKeyExists(organizations.customAttributes, source.attributeCode),
        ),
      );
    return targets.map(({ id }) => id);
  }
  if (source.scope === "self") return [source.organizationId];
  const descendants = await tx
    .select({ id: organizationClosures.descendantId })
    .from(organizationClosures)
    .where(eq(organizationClosures.ancestorId, source.organizationId))
    .orderBy(asc(organizationClosures.descendantId));
  return [...new Set([source.organizationId, ...descendants.map(({ id }) => id)])];
}
