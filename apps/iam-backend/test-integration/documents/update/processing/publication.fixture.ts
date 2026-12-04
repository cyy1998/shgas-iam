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
