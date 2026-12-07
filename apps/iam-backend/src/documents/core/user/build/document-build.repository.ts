import type {
  EffectiveOrganizationResponsibility,
  OrganizationResponsibilityResolver,
} from "@backend/directory/assignment-resolution/organization-responsibility";
import type { DbClient } from "@backend/platform/db";
import {
  organizationClosures,
  organizationResponsibilityTypes,
  organizations,
} from "@backend/platform/db/schema/public";
import type { DocumentResponsibility } from "@iam/contracts-core";
import type { CustomAttributeEntityType, CustomAttributeValues } from "@iam/contracts-core/custom-attributes";
import { eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  type DocumentCustomAttributeDefinition,
  hasCustomAttributeValues,
  loadEnabledDocumentCustomAttributeDefinitions,
} from "../../custom-attributes";
import { isOrganizationPathNodeInOrder } from "../../organization-path";
import { UserDocumentSourceIntegrityError } from "./document-build.error";
import { compareCodes, groupItemsBy } from "./user-document-build.helpers";
import type { UserDocumentBuildDataset, UserDocumentEffectiveRoleResolverPort } from "./user-document-build.repository";
import { createUserDocumentBuildRepository } from "./user-document-build.repository";

export interface DocumentResponsibilityRow extends Omit<DocumentResponsibility, "type"> {
  employmentId: number;
  typeCode: EffectiveOrganizationResponsibility["typeCode"];
  customAttributes: CustomAttributeValues;
}

type DocumentResponsibilityType = Pick<
  typeof organizationResponsibilityTypes.$inferSelect,
  "code" | "name" | "displayOrder"
>;

export type DocumentBuildDataset = UserDocumentBuildDataset & {
  responsibilityRows: DocumentResponsibilityRow[];
  responsibilityTypes: DocumentResponsibilityType[];
  customAttributeDefinitions: DocumentCustomAttributeDefinition[];
};

export interface DocumentBuildRepository {
  loadByUserIds: (userIds: number[], at: Date, signal?: AbortSignal) => Promise<DocumentBuildDataset>;
}

export function createDocumentBuildRepository(
  db: DbClient,
  roleAssignmentResolver: UserDocumentEffectiveRoleResolverPort,
  responsibilityResolver: Pick<OrganizationResponsibilityResolver, "resolveEffectiveResponsibilities">,
): DocumentBuildRepository {
  const baseRepository = createUserDocumentBuildRepository(db, roleAssignmentResolver);
  return {
    async loadByUserIds(userIds, at, signal) {
      signal?.throwIfAborted();
      const dataset = await baseRepository.loadByUserIds(userIds, signal);
      signal?.throwIfAborted();
      const employmentIds = dataset.employments.map((employment) => employment.id);
      const resolved = await responsibilityResolver.resolveEffectiveResponsibilities({
        employmentIds,
        at,
      });
      signal?.throwIfAborted();
      const identities = employmentIds.flatMap((employmentId) =>
        (resolved.get(employmentId) ?? []).map((responsibility) => ({
          employmentId,
          ...responsibility,
        })),
      );
      const targetOrganizationIds = unique(identities.map((row) => row.targetOrganizationId));
      const targetPaths = await loadTargetOrganizationPaths(db, targetOrganizationIds);
      signal?.throwIfAborted();
      const entityTypes: CustomAttributeEntityType[] = [];
      if (dataset.users.some(({ customAttributes }) => hasCustomAttributeValues(customAttributes)))
        entityTypes.push("user");
      if (dataset.positions.some(({ customAttributes }) => hasCustomAttributeValues(customAttributes)))
        entityTypes.push("position");
      if (
        dataset.orgPathRows.some(({ customAttributes }) => hasCustomAttributeValues(customAttributes)) ||
        [...targetPaths.values()].some((path) => hasCustomAttributeValues(path.at(-1)?.customAttributes ?? {}))
      )
        entityTypes.push("organization");
      const customAttributeDefinitions = await loadEnabledDocumentCustomAttributeDefinitions(db, entityTypes);
      signal?.throwIfAborted();
      const typeCodes = unique(identities.map(({ typeCode }) => typeCode));
      const responsibilityTypes =
        typeCodes.length === 0
          ? []
          : await db
              .select({
                code: organizationResponsibilityTypes.code,
                name: organizationResponsibilityTypes.name,
                displayOrder: organizationResponsibilityTypes.displayOrder,
              })
              .from(organizationResponsibilityTypes)
              .where(inArray(organizationResponsibilityTypes.code, typeCodes));
      signal?.throwIfAborted();
      if (responsibilityTypes.length !== typeCodes.length) {
        throw new UserDocumentSourceIntegrityError("Organization Responsibility Snapshot type is missing");
      }
      return {
        ...dataset,
        customAttributeDefinitions,
        responsibilityTypes,
        responsibilityRows: identities.map((identity) => {
          const path = targetPaths.get(identity.targetOrganizationId);
          const target = path?.at(-1);
          if (path === undefined || target === undefined || target.id !== identity.targetOrganizationId) {
            throw new UserDocumentSourceIntegrityError("Organization Responsibility Snapshot reference is incomplete");
          }
          return {
            employmentId: identity.employmentId,
            typeCode: identity.typeCode,
            customAttributes: target.customAttributes,
            targetOrganization: {
              code: target.code,
              name: target.name,
              type: target.type,
              path: path.map(({ id: _id, customAttributes: _customAttributes, ...node }) => node),
            },
          };
        }),
      };
    },
  };
}

async function loadTargetOrganizationPaths(db: DbClient, targetOrganizationIds: number[]) {
  if (targetOrganizationIds.length === 0) return new Map<number, ResponsibilityOrganizationNode[]>();

  const ancestor = alias(organizations, "user_document_responsibility_target_ancestor");
  const rows = await db
    .select({
      targetOrganizationId: organizationClosures.descendantId,
      id: ancestor.id,
      depth: organizationClosures.depth,
      code: ancestor.orgCode,
      name: ancestor.orgName,
      type: ancestor.orgType,
      level: ancestor.level,
      parentId: ancestor.parentId,
      customAttributes: sql<CustomAttributeValues>`CASE WHEN ${organizationClosures.depth} = 0
        THEN ${ancestor.customAttributes} ELSE '{}'::jsonb END`,
    })
    .from(organizationClosures)
    .innerJoin(ancestor, eq(organizationClosures.ancestorId, ancestor.id))
    .where(inArray(organizationClosures.descendantId, targetOrganizationIds));
  const grouped = groupItemsBy(rows, (row) => row.targetOrganizationId);
  return new Map(
    [...grouped].map(([targetOrganizationId, pathRows]) => [
      targetOrganizationId,
      pathRows
        .sort((left, right) => right.depth - left.depth || compareCodes(left.code, right.code))
        .map(({ targetOrganizationId: _targetOrganizationId, depth, level, parentId, ...node }, index, path) => {
          if (!isOrganizationPathNodeInOrder({ level, parentId }, depth, index, path.length, path[index - 1]?.id)) {
            throw new UserDocumentSourceIntegrityError("Organization Responsibility Snapshot path is incomplete");
          }
          return {
            ...node,
            level,
            distanceToTarget: depth,
          };
        }),
    ]),
  );
}

type ResponsibilityOrganizationNode = DocumentResponsibility["targetOrganization"]["path"][number] & {
  id: number;
  customAttributes: CustomAttributeValues;
};

function unique<T>(items: readonly T[]) {
  return [...new Set(items)];
}
