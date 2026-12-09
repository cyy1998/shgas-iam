import type { AdminModuleCode } from "@iam/contracts-directory";

export interface AdminOperationInput {
  operationInput: unknown;
}

interface AdminQueryOperationClassification {
  module: AdminModuleCode;
  type: "query";
  resourceType: string;
}

interface AdminMutationOperationClassification {
  module: AdminModuleCode;
  type: "mutation";
  resourceType: string;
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
    case "user":
      return readResourceIdentifier(target, ["userId"]);
    default:
      return "collection";
  }
}

function mutationFor(module: AdminModuleCode, resourceType: string = module) {
  return (...keys: string[]): AdminMutationOperationClassification => ({
    module,
    type: "mutation",
    resourceType,
    resourceIdentifier: (input) => readResourceIdentifier(input.operationInput, keys),
  });
}

const clientMutation = mutationFor("client");
const definitionMutation = mutationFor("user", "custom_attribute_definition");
const delegationMutation = mutationFor("delegation");
const employmentMutation = mutationFor("employment");
const loginRestrictionMutation = mutationFor("sessionManagement", "loginRestriction");
const organizationMutation = mutationFor("organization");
const positionMutation = mutationFor("position");
const responsibilityTypeMutation = mutationFor("organizationResponsibility", "organizationResponsibilityType");
const responsibilityMutation = mutationFor("organizationResponsibility", "organizationResponsibilityAssignment");
const roleAssignmentMutation = mutationFor("role", "roleAssignment");
const roleMutation = mutationFor("role");
const userMutation = mutationFor("user");

export const ADMIN_OPERATION_REGISTRY = {
  "admin.delegation.search": { module: "delegation", type: "query", resourceType: "delegation" },
  "admin.delegation.create": delegationMutation("delegatorUsername"),
  "admin.delegation.update": delegationMutation("id"),
  "admin.delegation.selectUsers": { module: "delegation", type: "query", resourceType: "delegationUserOption" },
  "admin.delegation.selectClients": { module: "delegation", type: "query", resourceType: "delegationClientOption" },
  "admin.delegation.selectOrganizations": {
    module: "delegation",
    type: "query",
    resourceType: "delegationOrganizationOption",
  },
  "admin.authorization.capabilitySummary": { module: "user", type: "query", resourceType: "adminCapability" },
  "admin.audit.search": { module: "audit", type: "query", resourceType: "auditLog" },
  "admin.systemConfig.list": { module: "systemConfig", type: "query", resourceType: "systemConfig" },
  "admin.systemConfig.update": mutationFor("systemConfig")("sectionKey"),

  "admin.client.search": { module: "client", type: "query", resourceType: "client" },
  "admin.client.detail": { module: "client", type: "query", resourceType: "client" },
  "admin.client.create": clientMutation("clientCode"),
  "admin.client.update": clientMutation("clientCode"),
  "admin.client.updateStatus": clientMutation("clientCode"),
  "admin.client.delete": clientMutation("clientCode"),
  "admin.clientAdmission.preview": { module: "client", type: "query", resourceType: "client" },
  "admin.clientAdmission.save": clientMutation("clientCode"),
  "admin.clientAdmission.setEnabled": clientMutation("clientCode"),
  "admin.clientAdmission.detail": { module: "client", type: "query", resourceType: "client" },
  "admin.clientSso.delete": clientMutation("clientCode"),
  "admin.clientSso.detail": { module: "client", type: "query", resourceType: "client" },
  "admin.clientSso.save": clientMutation("clientCode"),
  "admin.clientSso.selectProtocol": clientMutation("clientCode"),
  "admin.clientSso.setEnabled": clientMutation("clientCode"),
  "admin.clientSso.rotateSecret": clientMutation("clientCode"),
  "admin.clientSso.readSecret": clientMutation("clientCode"),

  "admin.employment.search": { module: "employment", type: "query", resourceType: "employment" },
  "admin.employment.detail": { module: "employment", type: "query", resourceType: "employment" },
  "admin.employment.create": employmentMutation("username"),
  "admin.employment.update": employmentMutation("id"),
  "admin.employment.pause": employmentMutation("id"),
  "admin.employment.resume": employmentMutation("id"),
  "admin.employment.end": employmentMutation("id"),
  "admin.employment.transfer": employmentMutation("id"),
  "admin.employment.setPrimary": employmentMutation("id"),
  "admin.employment.clearPrimary": employmentMutation("id"),
  "admin.employment.resignUser": userMutation("username"),

  "admin.organization.search": { module: "organization", type: "query", resourceType: "organization" },
  "admin.organization.children": { module: "organization", type: "query", resourceType: "organization" },
  "admin.organization.selector": { module: "organization", type: "query", resourceType: "organization" },
  "admin.organization.detail": { module: "organization", type: "query", resourceType: "organization" },
  "admin.organization.create": organizationMutation("orgCode"),
  "admin.organization.update": organizationMutation("orgCode"),
  "admin.organization.updateStatus": organizationMutation("orgCode"),
  "admin.organization.delete": organizationMutation("orgCode"),

  "admin.organizationResponsibility.listTypes": {
    module: "organizationResponsibility",
    type: "query",
    resourceType: "organizationResponsibilityType",
  },
  "admin.organizationResponsibility.createType": responsibilityTypeMutation("code"),
  "admin.organizationResponsibility.updateType": responsibilityTypeMutation("code"),
  "admin.organizationResponsibility.setTypeEnabled": responsibilityTypeMutation("code"),
  "admin.organizationResponsibility.listAssignments": {
    module: "organizationResponsibility",
    type: "query",
    resourceType: "organizationResponsibilityAssignment",
  },
  "admin.organizationResponsibility.searchAssignments": {
    module: "organizationResponsibility",
    type: "query",
    resourceType: "organizationResponsibilityAssignment",
  },
  "admin.organizationResponsibility.detailAssignment": {
    module: "organizationResponsibility",
    type: "query",
    resourceType: "organizationResponsibilityAssignment",
  },
  "admin.organizationResponsibility.createAssignment": {
    module: "organizationResponsibility",
    type: "mutation",
    resourceType: "organizationResponsibilityAssignment",
    resourceIdentifier: () => "create-request",
  },
  "admin.organizationResponsibility.pauseAssignment": responsibilityMutation("id"),
  "admin.organizationResponsibility.resumeAssignment": responsibilityMutation("id"),
  "admin.organizationResponsibility.endAssignment": responsibilityMutation("id"),

  "admin.position.search": { module: "position", type: "query", resourceType: "position" },
  "admin.position.detail": { module: "position", type: "query", resourceType: "position" },
  "admin.position.create": positionMutation("posCode"),
  "admin.position.update": positionMutation("posCode"),
  "admin.position.updateStatus": positionMutation("posCode"),
  "admin.position.delete": positionMutation("posCode"),

  "admin.role.search": { module: "role", type: "query", resourceType: "role" },
  "admin.role.detail": { module: "role", type: "query", resourceType: "role" },
  "admin.role.create": roleMutation("roleCode"),
  "admin.role.update": roleMutation("roleCode"),
  "admin.role.updateStatus": roleMutation("roleCode"),
  "admin.role.delete": roleMutation("roleCode"),
  "admin.role.assignments.search": { module: "role", type: "query", resourceType: "roleAssignment" },
  "admin.role.assignments.create": roleAssignmentMutation("roleCode"),
  "admin.role.assignments.updateScope": roleAssignmentMutation("assignmentId", "roleCode"),
  "admin.role.assignments.delete": roleAssignmentMutation("assignmentId", "roleCode"),

  "admin.sessionManagement.listLoginRestrictions": {
    module: "sessionManagement",
    type: "query",
    resourceType: "loginRestriction",
  },
  "admin.sessionManagement.listSessions": { module: "sessionManagement", type: "query", resourceType: "session" },
  "admin.sessionManagement.releaseLoginRestriction": loginRestrictionMutation("userId"),
  "admin.sessionManagement.revokeSessions": {
    module: "sessionManagement",
    type: "mutation",
    resourceType: "session",
    resourceIdentifier: identifySessionRevocation,
  },

  "admin.customAttribute.list": { module: "user", type: "query", resourceType: "custom_attribute_definition" },
  "admin.customAttribute.create": definitionMutation("code"),
  "admin.customAttribute.update": definitionMutation("code"),
  "admin.customAttribute.setEnabled": definitionMutation("code"),

  "admin.user.search": { module: "user", type: "query", resourceType: "user" },
  "admin.user.detail": { module: "user", type: "query", resourceType: "user" },
  "admin.user.generatePassword": { module: "user", type: "query", resourceType: "passwordCandidate" },
  "admin.user.create": userMutation("username"),
  "admin.user.update": userMutation("username"),
  "admin.user.updateStatus": userMutation("username"),
  "admin.user.delete": userMutation("username"),
  "admin.user.resetPassword": userMutation("username"),
  "admin.user.unlinkWecom": userMutation("username"),
  "admin.user.unlinkWecomExternalBinding": userMutation("username"),
} as const satisfies Record<string, AdminOperationClassification>;

export const ADMIN_AUTHORIZATION_OPERATION_REGISTRY = ADMIN_OPERATION_REGISTRY;
export type AdminOperationId = keyof typeof ADMIN_OPERATION_REGISTRY;
