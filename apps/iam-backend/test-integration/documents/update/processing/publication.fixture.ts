import { lockAndPublishOrganizationDocuments } from "@backend/documents/core/organization/worker/processor";
import type { PreparedDocumentPublication } from "@backend/documents/core/update";
import type { DbTransaction } from "@backend/platform/db";
import { OrganizationStatus, OrganizationType } from "@iam/contracts-core";

export function organizationPublicationFields(id: number, name: string) {
  const node = { code: `ORG-${id}`, name, type: OrganizationType.Department, level: 1 };
  return {
    ...node,
    searchVisible: true,
    schemaVersion: 2,
    status: OrganizationStatus.Enable,
    isVirtual: false,
    isEntity: true,
    path: [{ ...node, distanceToTarget: 0 }],
    pathCodes: [node.code],
  };
}

export function publishTestDocuments(
  tx: DbTransaction,
  prepared: readonly PreparedDocumentPublication<{ name: string; sourceVersion?: string }>[],
) {
  return lockAndPublishOrganizationDocuments(
    tx,
    prepared.map(({ document, ...claim }) => ({
      ...claim,
      document: {
        values: {
          ...organizationPublicationFields(claim.targetId, document.name),
          customAttributes: document.sourceVersion ? { source_version: document.sourceVersion } : null,
        },
      },
    })),
  );
}
