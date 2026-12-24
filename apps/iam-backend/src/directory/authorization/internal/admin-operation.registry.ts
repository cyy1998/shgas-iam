export interface AdminOperationInput {
  operationInput: unknown;
}

interface AdminQueryOperationClassification {
  type: "query";
  allowHrAdmin: boolean;
}

interface AdminMutationOperationClassification {
  type: "mutation";
  resourceType: string;
  allowHrAdmin: boolean;
  resourceIdentifier: (input: AdminOperationInput) => string | number;
}

const maximumResourceIdentifierLength = 128;

function normalizePrimitiveIdentifier(value: string | number) {
  if (typeof value === "number" || value.length <= maximumResourceIdentifierLength) return value;
  return `${value.slice(0, maximumResourceIdentifierLength - 3)}...`;
}

type AdminOperationClassification = AdminQueryOperationClassification | AdminMutationOperationClassification;

function readOwnProperty(input: unknown, key: string): unknown {
  try {
    if (input && typeof input === "object" && Object.hasOwn(input, key)) {
      return (input as Record<string, unknown>)[key];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readResourceIdentifier(input: unknown, keys: readonly string[]) {
  for (const key of keys) {
    const value = readOwnProperty(input, key);
    if (typeof value === "string" || typeof value === "number") return normalizePrimitiveIdentifier(value);
  }
  return "collection";
}

function identifySessionRevocation(input: AdminOperationInput) {
  const target = readOwnProperty(input.operationInput, "target");
  switch (readOwnProperty(target, "type")) {
    case "session":
      return readResourceIdentifier(target, ["principalSessionId"]);
    case "clientSession":
      return readResourceIdentifier(target, ["clientSessionId"]);
    case "user":
      return readResourceIdentifier(target, ["userId"]);
    default:
      return "collection";
  }
}

function mutationFor(resourceType: string) {
  return (allowHrAdmin: boolean, ...keys: string[]): AdminMutationOperationClassification => ({
    type: "mutation",
    resourceType,
    allowHrAdmin,
    resourceIdentifier: (input) => readResourceIdentifier(input.operationInput, keys),
  });
}

const clientMutation = mutationFor("client");
const definitionMutation = mutationFor("custom_attribute_definition");
const delegationMutation = mutationFor("delegation");
const employmentMutation = mutationFor("employment");
const loginRestrictionMutation = mutationFor("loginRestriction");
const organizationMutation = mutationFor("organization");
const positionMutation = mutationFor("position");
const responsibilityTypeMutation = mutationFor("organizationResponsibilityType");
const responsibilityMutation = mutationFor("organizationResponsibilityAssignment");
const roleAssignmentMutation = mutationFor("roleAssignment");
const roleMutation = mutationFor("role");
const userMutation = mutationFor("user");

export const ADMIN_OPERATION_REGISTRY = {
  "admin.delegation.search": { type: "query", allowHrAdmin: false },
  "admin.delegation.create": delegationMutation(false, "delegatorUsername"),
  "admin.delegation.update": delegationMutation(false, "id"),
  "admin.delegation.selectUsers": { type: "query", allowHrAdmin: false },
  "admin.delegation.selectClients": { type: "query", allowHrAdmin: false },
  "admin.delegation.selectOrganizations": { type: "query", allowHrAdmin: false },
  "admin.authorization.capabilitySummary": { type: "query", allowHrAdmin: true },
  "admin.audit.search": { type: "query", allowHrAdmin: false },
  "admin.systemConfig.list": { type: "query", allowHrAdmin: false },
  "admin.systemConfig.update": mutationFor("systemConfig")(false, "sectionKey"),

  "admin.client.search": { type: "query", allowHrAdmin: false },
  "admin.client.detail": { type: "query", allowHrAdmin: false },
  "admin.client.create": clientMutation(false, "clientCode"),
  "admin.client.update": clientMutation(false, "clientCode"),
  "admin.client.updateStatus": clientMutation(false, "clientCode"),
  "admin.client.delete": clientMutation(false, "clientCode"),
  "admin.clientAdmission.preview": { type: "query", allowHrAdmin: false },
  "admin.clientAdmission.save": clientMutation(false, "clientCode"),
  "admin.clientAdmission.setEnabled": clientMutation(false, "clientCode"),
  "admin.clientAdmission.detail": { type: "query", allowHrAdmin: false },
  "admin.clientSso.delete": clientMutation(false, "clientCode"),
  "admin.clientSso.detail": { type: "query", allowHrAdmin: false },
  "admin.clientSso.save": clientMutation(false, "clientCode"),
  "admin.clientSso.selectProtocol": clientMutation(false, "clientCode"),
  "admin.clientSso.setEnabled": clientMutation(false, "clientCode"),
  "admin.clientSso.rotateSecret": clientMutation(false, "clientCode"),
  "admin.clientSso.revokePreviousSecret": clientMutation(false, "clientCode"),
  "admin.clientSso.revokeAllSecrets": clientMutation(false, "clientCode"),

  "admin.employment.search": { type: "query", allowHrAdmin: true },
  "admin.employment.detail": { type: "query", allowHrAdmin: true },
  "admin.employment.create": employmentMutation(true, "username"),
  "admin.employment.update": employmentMutation(true, "id"),
  "admin.employment.pause": employmentMutation(true, "id"),
  "admin.employment.resume": employmentMutation(true, "id"),
  "admin.employment.end": employmentMutation(true, "id"),
  "admin.employment.transfer": employmentMutation(true, "id"),
  "admin.employment.setPrimary": employmentMutation(true, "id"),
  "admin.employment.clearPrimary": employmentMutation(true, "id"),
  "admin.employment.resignUser": userMutation(true, "username"),

  "admin.organization.search": { type: "query", allowHrAdmin: true },
  "admin.organization.children": { type: "query", allowHrAdmin: true },
  "admin.organization.selector": { type: "query", allowHrAdmin: true },
  "admin.organization.detail": { type: "query", allowHrAdmin: true },
  "admin.organization.create": organizationMutation(true, "orgCode"),
  "admin.organization.update": organizationMutation(true, "orgCode"),
  "admin.organization.updateStatus": organizationMutation(true, "orgCode"),
  "admin.organization.previewDelete": { type: "query", allowHrAdmin: true },
  "admin.organization.confirmDelete": organizationMutation(true, "orgCode"),
  "admin.organization.delete": organizationMutation(true, "orgCode"),

  "admin.organizationResponsibility.listTypes": { type: "query", allowHrAdmin: true },
  "admin.organizationResponsibility.createType": responsibilityTypeMutation(false, "code"),
  "admin.organizationResponsibility.updateType": responsibilityTypeMutation(false, "code"),
  "admin.organizationResponsibility.setTypeEnabled": responsibilityTypeMutation(false, "code"),
  "admin.organizationResponsibility.listAssignments": { type: "query", allowHrAdmin: true },
  "admin.organizationResponsibility.searchAssignments": { type: "query", allowHrAdmin: true },
  "admin.organizationResponsibility.detailAssignment": { type: "query", allowHrAdmin: true },
  "admin.organizationResponsibility.createAssignment": {
    type: "mutation",
    resourceType: "organizationResponsibilityAssignment",
    resourceIdentifier: () => "create-request",
    allowHrAdmin: true,
  },
  "admin.organizationResponsibility.pauseAssignment": responsibilityMutation(true, "id"),
  "admin.organizationResponsibility.resumeAssignment": responsibilityMutation(true, "id"),
  "admin.organizationResponsibility.endAssignment": responsibilityMutation(true, "id"),

  "admin.position.search": { type: "query", allowHrAdmin: true },
  "admin.position.detail": { type: "query", allowHrAdmin: true },
  "admin.position.create": positionMutation(false, "posCode"),
  "admin.position.update": positionMutation(false, "posCode"),
  "admin.position.updateStatus": positionMutation(false, "posCode"),
  "admin.position.previewDelete": { type: "query", allowHrAdmin: false },
  "admin.position.confirmDelete": positionMutation(false, "posCode"),
  "admin.position.delete": positionMutation(false, "posCode"),

  "admin.role.search": { type: "query", allowHrAdmin: false },
  "admin.role.detail": { type: "query", allowHrAdmin: false },
  "admin.role.create": roleMutation(false, "roleCode"),
  "admin.role.update": roleMutation(false, "roleCode"),
  "admin.role.updateStatus": roleMutation(false, "roleCode"),
  "admin.role.delete": roleMutation(false, "roleCode"),
  "admin.role.assignments.search": { type: "query", allowHrAdmin: false },
  "admin.role.assignments.create": roleAssignmentMutation(false, "roleCode"),
  "admin.role.assignments.updateScope": roleAssignmentMutation(false, "assignmentId", "roleCode"),
  "admin.role.assignments.delete": roleAssignmentMutation(false, "assignmentId", "roleCode"),

  "admin.sessionManagement.listLoginRestrictions": { type: "query", allowHrAdmin: false },
  "admin.sessionManagement.listSessions": { type: "query", allowHrAdmin: false },
  "admin.sessionManagement.releaseLoginRestriction": loginRestrictionMutation(false, "userId"),
  "admin.sessionManagement.revokeSessions": {
    type: "mutation",
    resourceType: "session",
    resourceIdentifier: identifySessionRevocation,
    allowHrAdmin: false,
  },

  "admin.customAttribute.list": { type: "query", allowHrAdmin: false },
  "admin.customAttribute.create": definitionMutation(false, "code"),
  "admin.customAttribute.update": definitionMutation(false, "code"),
  "admin.customAttribute.setEnabled": definitionMutation(false, "code"),

  "admin.user.search": { type: "query", allowHrAdmin: true },
  "admin.user.detail": { type: "query", allowHrAdmin: true },
  "admin.user.generatePassword": { type: "query", allowHrAdmin: false },
  "admin.user.create": userMutation(false, "username"),
  "admin.user.update": userMutation(true, "username"),
  "admin.user.updateStatus": userMutation(true, "username"),
  "admin.user.delete": userMutation(false, "username"),
  "admin.user.resetPassword": userMutation(true, "username"),
  "admin.user.unlinkWecom": userMutation(false, "username"),
  "admin.user.unlinkWecomExternalBinding": userMutation(false, "username"),
} as const satisfies Record<string, AdminOperationClassification>;

export type AdminOperationId = keyof typeof ADMIN_OPERATION_REGISTRY;
