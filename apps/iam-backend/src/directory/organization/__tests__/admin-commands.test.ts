import { expect, mock, test } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import type { AdminOrganizationMutationDenial } from "@backend/directory/authorization/admin";
import { createCustomAttributeRepository } from "@backend/directory/custom-attribute/admin-queries";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { relations } from "@backend/platform/db/relations";
import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { drizzle } from "drizzle-orm/postgres-js";
import { bindOrganizationParticipants, createOrganizationCommands } from "../admin-commands";
import { createOrganizationQueries, createOrganizationRepository } from "../admin-queries";

const organization = {
  id: 1,
  orgCode: "ORG",
  orgName: "Organization",
  level: OrganizationLevel.One,
  orgType: OrganizationType.Department,
  status: OrganizationStatus.Enable,
  parentId: -1,
  businessParentId: -1,
  path: "/1",
  orderNum: 0,
  isVirtual: false,
  isEntity: true,
  isDelete: false,
  customAttributes: {},
  createTime: new Date("2026-12-01T00:00:00Z"),
  updateTime: new Date("2026-12-01T00:00:00Z"),
  parent: null,
  children: [],
};

function fixture({
  parent = organization,
  existing = organization,
  zeroRows = false,
  outsideResponsibility = false,
}: {
  parent?: typeof organization | null;
  existing?: typeof organization;
  zeroRows?: boolean;
  outsideResponsibility?: boolean;
} = {}) {
  const denyMutation = mock((input: AdminOrganizationMutationDenial): never => {
    if (input.concealExistence) throw new OrganizationNotFoundError();
    throw new Error(input.reason);
  });
  const authorization = {
    kind: "scoped" as const,
    organizationIds: [1, 2],
    rootOrganizationIds: [1],
    denyMutation,
    getAllowedActions: unexpectedTestCall,
  };
  const recordAuditLog = mock(async () => {});
  const recordChanges = mock(async (_changes: unknown) => {});
  const listOrgChildrenByParentCode = mock(unexpectedTestCall);
  const setOrganization = mock(unexpectedTestCall);
  const updateOrganizationByCode = mock(async () => (zeroRows ? null : existing));
  const softDeleteOrganizationByCode = mock(async () => (zeroRows ? null : { ...existing, isDelete: true }));
  const db = Object.assign(drizzle.mock({ relations }), {
    $client: null as never,
  });
  const queryDeps = {
    organizationRepository: {
      ...createOrganizationRepository(db),
      findOrganizationIdByCode: unexpectedTestCall,
      getOrganizationByCodeForAdmin: async () => parent,
      countOpenEmploymentsByOrgCode: async () => 0,
      listOrgChildrenByParentCode,
      searchOrganizationsForAdmin: unexpectedTestCall,
      getOrganizationSelectorNodesForAdmin: unexpectedTestCall,
    },
    customAttributeDefinitions: { ...createCustomAttributeRepository(db), list: async () => [] },
    responsibilityReader: {
      hasOpenAssignmentTargetingOrganizationSubtree: async () => outsideResponsibility,
      hasOpenAssignmentTargetingOrganizationSubtreeOutsideScope: async () => outsideResponsibility,
    },
  };
  const commands = createOrganizationCommands(
    {
      organizationRepository: queryDeps.organizationRepository,
      clock: { nowDate: () => new Date() },
      uow: createSourceCommandTestUnitOfWork(),
      recordUserDocumentChanges: (_tx, changes) => recordChanges(changes),
      recordOrganizationDocumentChanges: (_tx, changes) => recordChanges(changes),
    },
    (tx, source) => {
      const participants = bindOrganizationParticipants(tx, source);
      return {
        ...participants,
        organizationRepository: {
          ...participants.organizationRepository,
          lockOrganizationByCode: async () => existing,
          findOrganizationIdByCode: async () => null,
          findEnabledOrganizationByCode: async () => parent,
          findOrganizationByCodeIncludingDisabled: async () => parent,
          setOrganization,
          updateOrganizationByCode,
          softDeleteOrganizationByCode,
          getDeletionBlockers: async () => ({ hasActiveChildren: false, hasOpenEmployments: false }),
          hasOpenEmploymentsInSubtree: async () => false,
          hasOpenDelegationsByOrganizationId: async () => false,
        },
        customAttributeDefinitions: { ...participants.customAttributeDefinitions, lockForValues: unexpectedTestCall },
        auditService: { recordAuditLog },
        responsibilityParentLifecycle: { assertNoOpenAssignmentsTargetingOrganizationSubtree: async () => {} },
      };
    },
  );
  const service = { ...createOrganizationQueries(queryDeps), ...commands };
  return {
    service,
    authorization,
    denyMutation,
    listOrgChildrenByParentCode,
    setOrganization,
    updateOrganizationByCode,
    softDeleteOrganizationByCode,
    recordAuditLog,
    recordChanges,
  };
}

test.each(["update", "delete"] as const)(
  "fails a zero-row Organization %s without audit or invalidation",
  async (command) => {
    const { service, updateOrganizationByCode, softDeleteOrganizationByCode, recordAuditLog, recordChanges } = fixture({
      zeroRows: true,
    });
    const commands = {
      update: () => service.updateOrganization("ORG", { orgName: "Changed" }),
      delete: () => service.deleteOrganization("ORG"),
    };
    expect(await captureRejection(commands[command]())).toMatchObject({
      message: `Locked Organization ${command} returned no row`,
    });
    expect(command === "update" ? updateOrganizationByCode : softDeleteOrganizationByCode).toHaveBeenCalledTimes(1);
    expect(recordAuditLog).not.toHaveBeenCalled();
    expect(recordChanges).not.toHaveBeenCalled();
  },
);

test("uses an opaque blocker when an Open responsibility is outside the actor's scope", async () => {
  const { service, authorization } = fixture({ outsideResponsibility: true });
  const { authorizationFacts } = await service.getOrganizationDetailByCodeForAdmin("ORG", authorization);
  expect(authorizationFacts).toMatchObject({
    hasOpenResponsibilityAssignment: true,
    hasUnmanageableOpenResponsibilityAssignment: true,
  });
  expect(authorizationFacts).not.toHaveProperty("assignmentId");
});

test("returns 404 before listing children under a concealed parent", async () => {
  const { service, authorization, listOrgChildrenByParentCode } = fixture({ parent: null });
  const failure = await captureRejection(service.getOrganizationChildrenForAdmin("OTHER", 1, 20, authorization));
  expect(failure).toBeInstanceOf(OrganizationNotFoundError);
  expect(listOrgChildrenByParentCode).not.toHaveBeenCalled();
});

test.each([
  { name: "a root", parentCode: null, parent: null, reason: "ACTION_NOT_GRANTED", identifier: "CHILD" },
  { name: "a missing parent", parentCode: "PARENT", parent: null, reason: "RESOURCE_OUT_OF_SCOPE", conceal: true },
  {
    name: "an out-of-scope parent",
    parentCode: "PARENT",
    parent: { ...organization, id: 99 },
    reason: "RESOURCE_OUT_OF_SCOPE",
    conceal: true,
  },
  {
    name: "a paused parent",
    parentCode: "PARENT",
    parent: { ...organization, status: OrganizationStatus.Pause },
    reason: "RESOURCE_STATE_NOT_ACTIONABLE",
  },
  {
    name: "a disabled parent",
    parentCode: "PARENT",
    parent: { ...organization, status: OrganizationStatus.Disable },
    reason: "RESOURCE_STATE_NOT_ACTIONABLE",
  },
] as const)(
  "denies HR creation under $name before writing",
  async ({ parent, parentCode, reason, conceal, identifier = "PARENT" }) => {
    const { service, authorization, denyMutation, setOrganization } = fixture({ parent });
    const input = {
      orgCode: "CHILD",
      orgName: "Child",
      orgType: OrganizationType.Department,
      status: OrganizationStatus.Enable as const,
      path: "/1/2",
      level: OrganizationLevel.Two,
      parentCode,
    };
    expect(await captureRejection(service.setOrganization(input, undefined, authorization))).toBeDefined();
    expect(denyMutation).toHaveBeenCalledWith({
      operationId: "admin.organization.create",
      resourceIdentifier: identifier,
      reason,
      ...(conceal ? { concealExistence: true } : {}),
    });
    expect(setOrganization).not.toHaveBeenCalled();
  },
);

test("denies HR Organization code changes while allowing an approved name change", async () => {
  const { service, authorization, denyMutation, updateOrganizationByCode } = fixture();
  expect(
    await captureRejection(service.updateOrganization("ORG", { orgCode: "RENAMED" }, undefined, authorization)),
  ).toBeDefined();
  expect(denyMutation).toHaveBeenCalledWith({
    operationId: "admin.organization.update",
    resourceIdentifier: "ORG",
    reason: "ACTION_NOT_GRANTED",
  });
  expect(updateOrganizationByCode).not.toHaveBeenCalled();
  expect(await service.updateOrganization("ORG", { orgName: "Renamed" }, undefined, authorization)).toEqual({
    changed: true,
    result: null,
  });
});

test.each([
  ["updateStatus", "admin.organization.updateStatus"],
  ["delete", "admin.organization.delete"],
] as const)("conceals an out-of-scope HR Organization %s before writing", async (command, operationId) => {
  const { service, authorization, denyMutation, updateOrganizationByCode, softDeleteOrganizationByCode } = fixture({
    existing: { ...organization, id: 99 },
  });
  const commands = {
    updateStatus: () => service.updateOrganizationStatus("ORG", OrganizationStatus.Pause, undefined, authorization),
    delete: () => service.deleteOrganization("ORG", undefined, authorization),
  };
  expect(await captureRejection(commands[command]())).toBeInstanceOf(OrganizationNotFoundError);
  expect(denyMutation).toHaveBeenCalledWith({
    operationId,
    resourceIdentifier: "ORG",
    reason: "RESOURCE_OUT_OF_SCOPE",
    concealExistence: true,
  });
  expect(updateOrganizationByCode).not.toHaveBeenCalled();
  expect(softDeleteOrganizationByCode).not.toHaveBeenCalled();
});
