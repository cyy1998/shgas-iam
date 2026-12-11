import { describe, expect, mock, test } from "bun:test";
import {
  ADMIN_OPERATION_REGISTRY,
  type AdminAuthorizedOperation,
  createAdminAuthorizationPolicy,
} from "@backend/directory/authorization/admin";
import { OrganizationResponsibilityAssignmentNotFoundError } from "@backend/directory/domain/organization-responsibility";
import { AuthzForbiddenError } from "@backend/platform/runtime/errors";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import {
  EmploymentStatus,
  OrganizationLevel,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationStatus,
  UserStatus,
} from "@iam/contracts-core";
import { ADMIN_MODULE_CODES } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";

const allowed = { allowed: true, reason: null } as const;
const denied = <Reason extends string>(reason: Reason) => ({ allowed: false, reason }) as const;
const ungranted = denied("ACTION_NOT_GRANTED");
const wrongState = denied("RESOURCE_STATE_NOT_ACTIONABLE");
const unmanaged = denied("USER_NOT_HR_MANAGED");
const outOfScope = denied("USER_HAS_OUT_OF_SCOPE_OPEN_EMPLOYMENT");

function actor(roles: string[]) {
  return {
    userId: 7,
    username: "operator",
    roles,
  };
}

const hrScope = {
  rootOrganizationIds: [10],
  organizationIds: [10, 11],
} as const;

function createPolicy(scope: typeof hrScope | null = null) {
  return createAdminAuthorizationPolicy({
    logger: { warn: mock() },
    hrAdministrationScopeResolver: {
      resolveForActor: async () => scope,
    },
  });
}

describe("Admin Authorization Policy", () => {
  test("unions role capabilities and maps only canonical iam:admin to the complete summary", async () => {
    const policy = createPolicy();

    const summary = await policy.getCapabilitySummary(actor(["iam:user", "iam:admin"]));

    expect(summary.visibleModules).toEqual([
      "user",
      "organization",
      "organizationResponsibility",
      "position",
      "employment",
      "client",
      "role",
      "delegation",
      "sessionManagement",
      "audit",
      "systemConfig",
    ]);
    expect(summary.collectionActions).toEqual({
      delegation: { create: allowed },
      user: { create: allowed },
      employment: { create: allowed },
      organization: { createRoot: allowed },
      organizationResponsibility: {
        manageTypes: allowed,
        create: allowed,
      },
      position: {
        create: allowed,
        edit: allowed,
        changeStatus: allowed,
        delete: allowed,
      },
    });
    expect((await policy.getCapabilitySummary(actor(["configured:admin"]))).visibleModules).toEqual([]);
  });

  test("projects lifecycle Assignment actions for full and scoped administrators", async () => {
    const policy = createPolicy(hrScope);

    for (const roles of [["iam:admin"], ["iam:admin", "iam:hr-admin"]]) {
      const authorization = await policy.getOrganizationResponsibilityAuthorization(actor(roles));
      expect(authorization).toMatchObject({
        kind: "full",
        readScope: { kind: "full" },
      });
      expect(
        authorization.getAllowedActions({
          status: OrganizationResponsibilityAssignmentStatus.Enable,
        }),
      ).toEqual({
        pause: allowed,
        resume: wrongState,
        end: allowed,
      });
      expect(
        authorization.getAllowedActions({
          status: OrganizationResponsibilityAssignmentStatus.Pause,
        }),
      ).toEqual({
        pause: wrongState,
        resume: allowed,
        end: allowed,
      });
      expect(
        authorization.getAllowedActions({
          status: OrganizationResponsibilityAssignmentStatus.Disable,
        }),
      ).toEqual({
        pause: wrongState,
        resume: wrongState,
        end: wrongState,
      });
    }

    const scopedAuthorization = await policy.getOrganizationResponsibilityAuthorization(actor(["iam:hr-admin"]));
    expect(scopedAuthorization).toMatchObject({
      kind: "scoped",
      readScope: {
        kind: "scoped",
        organizationIds: hrScope.organizationIds,
      },
    });
    expect(
      scopedAuthorization.getAllowedActions({
        status: OrganizationResponsibilityAssignmentStatus.Enable,
      }),
    ).toEqual({
      pause: allowed,
      resume: wrongState,
      end: allowed,
    });
  });

  test("conceals scoped Organization Responsibility mutation denials with a safe log identifier", async () => {
    const logger = { warn: mock() };
    const policy = createAdminAuthorizationPolicy({
      logger,
      hrAdministrationScopeResolver: {
        resolveForActor: async () => ({
          rootOrganizationIds: [10, 20],
          organizationIds: [10, 11, 20, 21],
        }),
      },
    });
    const authorization = await policy.getOrganizationResponsibilityAuthorization(actor(["iam:hr-admin"]));
    expect(() =>
      authorization.denyMutation({
        operationId: "admin.organizationResponsibility.createAssignment",
        resourceIdentifier: "create-request",
        reason: "RESOURCE_OUT_OF_SCOPE",
      }),
    ).toThrow(OrganizationResponsibilityAssignmentNotFoundError);
    expect(logger.warn).toHaveBeenCalledWith(
      {
        event: SystemLogEvent.AdminAuthorizationDenied,
        actor: { userId: 7, username: "operator" },
        action: "admin.organizationResponsibility.createAssignment",
        resourceType: "organizationResponsibilityAssignment",
        resourceIdentifier: "create-request",
        reasonCode: "RESOURCE_OUT_OF_SCOPE",
      },
      "admin mutation authorization denied",
    );
  });

  test("grants User, Organization, Position, and the approved Employment slice to HR", async () => {
    const policy = createPolicy(hrScope);

    const summary = await policy.getCapabilitySummary(actor(["iam:user", "iam:hr-admin"]));

    expect(summary.visibleModules).toEqual([
      "user",
      "organization",
      "organizationResponsibility",
      "position",
      "employment",
    ]);
    expect(summary.collectionActions.organizationResponsibility.create).toEqual({
      allowed: true,
      reason: null,
    });
    expect(summary.collectionActions.employment.create).toEqual({
      allowed: true,
      reason: null,
    });
    expect(summary.collectionActions.user.create).toEqual(ungranted);
    expect(summary.collectionActions.organization.createRoot).toEqual(ungranted);
    const allowedOperationIds = new Set<string>([
      "admin.authorization.capabilitySummary",
      "admin.user.search",
      "admin.user.detail",
      "admin.user.update",
      "admin.user.updateStatus",
      "admin.user.resetPassword",
      "admin.organization.search",
      "admin.organization.children",
      "admin.organization.selector",
      "admin.organization.detail",
      "admin.organization.create",
      "admin.organization.update",
      "admin.organization.updateStatus",
      "admin.organization.delete",
      "admin.organizationResponsibility.listTypes",
      "admin.organizationResponsibility.listAssignments",
      "admin.organizationResponsibility.searchAssignments",
      "admin.organizationResponsibility.detailAssignment",
      "admin.organizationResponsibility.createAssignment",
      "admin.organizationResponsibility.pauseAssignment",
      "admin.organizationResponsibility.resumeAssignment",
      "admin.organizationResponsibility.endAssignment",
      "admin.position.search",
      "admin.position.detail",
      "admin.employment.search",
      "admin.employment.detail",
      "admin.employment.create",
      "admin.employment.update",
      "admin.employment.pause",
      "admin.employment.resume",
      "admin.employment.end",
      "admin.employment.transfer",
      "admin.employment.setPrimary",
      "admin.employment.clearPrimary",
      "admin.employment.resignUser",
    ]);
    const operations = Object.entries(ADMIN_OPERATION_REGISTRY);
    expect(operations.filter(([, operation]) => operation.allowHrAdmin === false)).toHaveLength(56);
    expect(new Set(operations.filter(([, operation]) => operation.allowHrAdmin).map(([id]) => id))).toEqual(
      allowedOperationIds,
    );
    expect(ADMIN_OPERATION_REGISTRY["admin.clientAdmission.preview"]).toMatchObject({
      type: "query",
      allowHrAdmin: false,
    });
    for (const [operationId] of operations) {
      expect(
        await policy.decideOperation({
          actor: actor(["iam:hr-admin"]),
          operationId,
        }),
      ).toEqual(allowedOperationIds.has(operationId) ? allowed : ungranted);
    }
  });

  test("projects HR User profile and password actions from any in-scope Open Employment", async () => {
    const authorization = await createPolicy(hrScope).getUserAuthorization(actor(["iam:hr-admin"]));

    expect(
      authorization.getAllowedActions({
        status: UserStatus.Enable,
        isDelete: false,
        openEmploymentOrganizationIds: [20, 10],
        endedEmploymentOrganizationIds: [],
      }),
    ).toEqual({
      editProfile: allowed,
      resetPassword: allowed,
      unlinkWecom: ungranted,
      changeStatus: outOfScope,
      delete: ungranted,
      resign: outOfScope,
    });
    expect(
      authorization.getAllowedActions({
        status: UserStatus.Pause,
        isDelete: false,
        openEmploymentOrganizationIds: [10],
        endedEmploymentOrganizationIds: [],
      }),
    ).toMatchObject({
      editProfile: allowed,
      resetPassword: denied("USER_NOT_ENABLED"),
    });
    expect(
      authorization.getAllowedActions({
        status: UserStatus.Enable,
        isDelete: false,
        openEmploymentOrganizationIds: [20],
        endedEmploymentOrganizationIds: [],
      }),
    ).toMatchObject({
      editProfile: unmanaged,
      resetPassword: unmanaged,
    });
    expect(
      authorization.getAllowedActions({
        status: UserStatus.Enable,
        isDelete: false,
        openEmploymentOrganizationIds: [],
        endedEmploymentOrganizationIds: [],
      }),
    ).toMatchObject({
      editProfile: unmanaged,
      resetPassword: unmanaged,
    });
  });

  test("allows HR resignation only for an all-in-scope first execution or a completed retry", async () => {
    const authorization = await createPolicy(hrScope).getUserAuthorization(actor(["iam:hr-admin"]));

    for (const [status, open, ended, isDelete, expected] of [
      [UserStatus.Enable, [10, 11], [], false, allowed],
      [UserStatus.Pause, [10, 20], [], false, outOfScope],
      [UserStatus.Disable, [], [10, 20], false, allowed],
      [UserStatus.Enable, [], [10], false, unmanaged],
      [UserStatus.Pause, [], [10], false, unmanaged],
      [UserStatus.Disable, [], [20], false, unmanaged],
      [UserStatus.Disable, [], [10], true, unmanaged],
    ] as const) {
      const actions = authorization.getAllowedActions({
        status,
        isDelete,
        openEmploymentOrganizationIds: open,
        endedEmploymentOrganizationIds: ended,
      });
      expect(actions.resign).toEqual(expected);
    }
  });

  test("allows HR User status changes only when every Open Employment is in scope", async () => {
    const authorization = await createPolicy(hrScope).getUserAuthorization(actor(["iam:hr-admin"]));

    for (const status of [UserStatus.Enable, UserStatus.Pause, UserStatus.Disable]) {
      for (const [organizationIds, expected] of [
        [[10, 11], allowed],
        [[10, 20], outOfScope],
        [[], unmanaged],
      ] as const) {
        const actions = authorization.getAllowedActions({
          status,
          isDelete: false,
          openEmploymentOrganizationIds: organizationIds,
          endedEmploymentOrganizationIds: [],
        });
        expect(actions.changeStatus).toEqual(expected);
      }
    }
  });

  test("rejects tRPC HR profile update fields outside the allowlist before resolving scope", async () => {
    const warn = mock();
    const resolveForActor = mock(async () => hrScope);
    const policy = createAdminAuthorizationPolicy({
      logger: { warn },
      hrAdministrationScopeResolver: { resolveForActor },
    });
    const hrActor = actor(["iam:hr-admin"]);

    const trpcAuthorization = await policy.assertOperationAllowed({
      actor: hrActor,
      operationId: "admin.user.update",
      operationInput: {
        username: "target",
        data: { name: "Target", mobile: null, userType: 1 },
      },
    });
    expect(trpcAuthorization.hrAdministrationScope).toEqual(hrScope);

    const forbiddenPatches = [
      { status: UserStatus.Pause },
      { orderNum: 3 },
      { wxId: null },
      { unexpected: true },
      { name: "Target", customAttributes: {} },
    ];
    for (const data of forbiddenPatches) {
      const failure = await captureRejection(
        policy.assertOperationAllowed({
          actor: hrActor,
          operationId: "admin.user.update",
          operationInput: { username: "target", data },
        }),
      );
      expect(failure).toBeInstanceOf(AuthzForbiddenError);
    }

    const adminAuthorization = await policy.assertOperationAllowed({
      actor: actor(["iam:admin"]),
      operationId: "admin.user.update",
      operationInput: { username: "target", data: { name: "Target", customAttributes: {} } },
    });
    expect(adminAuthorization.isFullAdmin).toBe(true);
    expect(resolveForActor).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(forbiddenPatches.length);
    expect(warn).toHaveBeenCalledWith(
      {
        event: SystemLogEvent.AdminAuthorizationDenied,
        actor: { userId: 7, username: "operator" },
        action: "admin.user.update",
        resourceType: "user",
        resourceIdentifier: "target",
        reasonCode: "ACTION_NOT_GRANTED",
      },
      "admin mutation authorization denied",
    );
  });

  test.each([
    { operationId: "admin.organization.create", operationInput: { orgCode: "ORG", customAttributes: {} } },
    { operationId: "admin.organization.update", operationInput: { orgCode: "ORG", data: { customAttributes: {} } } },
  ])(
    "limits tRPC custom attribute writes to full administrators for $operationId",
    async ({ operationId, operationInput }) => {
      const policy = createPolicy(hrScope);

      const failure = await captureRejection(
        policy.assertOperationAllowed({ actor: actor(["iam:hr-admin"]), operationId, operationInput }),
      );
      expect(failure).toBeInstanceOf(AuthzForbiddenError);

      const authorization = await policy.assertOperationAllowed({
        actor: actor(["iam:admin"]),
        operationId,
        operationInput,
      });
      expect(authorization.isFullAdmin).toBe(true);
    },
  );

  for (const role of ["iam:hr-admin", "iam:admin"]) {
    test(`${role} only blocks Transfer for a disabled User's Open Employment`, async () => {
      const authorization = await createPolicy(hrScope).getEmploymentAuthorization(actor([role]));
      const open = { status: EmploymentStatus.Pause, isPrimary: true };
      const enabled = authorization.getAllowedActions({ ...open, userStatus: UserStatus.Enable });
      const paused = authorization.getAllowedActions({ ...open, userStatus: UserStatus.Pause });
      const disabled = authorization.getAllowedActions({ ...open, userStatus: UserStatus.Disable });
      expect(enabled.transfer).toEqual(allowed);
      expect(paused).toEqual(enabled);
      expect(disabled).toEqual({ ...enabled, transfer: denied("USER_DISABLED") });
    });
  }

  test("projects the complete Employment action map for HR and full administrators", async () => {
    const policy = createPolicy(hrScope);
    const editable = { editDescription: allowed, editPeriod: allowed, end: allowed, transfer: allowed };
    const enabled = { ...editable, pause: allowed, resume: wrongState };
    const paused = { ...editable, pause: wrongState, resume: allowed };
    const primary = { setPrimary: wrongState, clearPrimary: allowed };
    const secondary = { setPrimary: allowed, clearPrimary: wrongState };
    const ended = {
      editDescription: wrongState,
      editPeriod: wrongState,
      end: wrongState,
      transfer: wrongState,
      pause: wrongState,
      resume: wrongState,
      setPrimary: wrongState,
      clearPrimary: wrongState,
    };
    for (const [role, status, isPrimary, expected] of [
      ["iam:hr-admin", EmploymentStatus.Enable, false, { ...enabled, ...secondary }],
      ["iam:hr-admin", EmploymentStatus.Pause, false, { ...paused, ...secondary }],
      ["iam:hr-admin", EmploymentStatus.Enable, true, { ...enabled, ...primary }],
      ["iam:hr-admin", EmploymentStatus.Disable, false, ended],
      ["iam:admin", EmploymentStatus.Pause, true, { ...paused, ...primary }],
    ] as const) {
      const authorization = await policy.getEmploymentAuthorization(actor([role]));
      expect(authorization.getAllowedActions({ userStatus: UserStatus.Enable, status, isPrimary })).toEqual(expected);
    }
  });

  test("reuses the HR scope resolved while authorizing an Employment operation", async () => {
    const resolveForActor = mock(async () => hrScope);
    const policy = createAdminAuthorizationPolicy({
      logger: { warn: mock() },
      hrAdministrationScopeResolver: { resolveForActor },
    });
    const hrActor = actor(["iam:hr-admin"]);

    const operationAuthorization = await policy.assertOperationAllowed({
      actor: hrActor,
      operationId: "admin.employment.detail",
      operationInput: { id: 4 },
    });
    const employmentAuthorization = await policy.getEmploymentAuthorization(
      hrActor,
      operationAuthorization.hrAdministrationScope,
    );

    expect(employmentAuthorization).toMatchObject({
      kind: "scoped",
      rootOrganizationIds: [10],
      organizationIds: [10, 11],
    });
    expect(resolveForActor).toHaveBeenCalledTimes(1);
  });

  test.each([
    { roles: ["iam:hr-admin"], isFullAdmin: false, kind: "scoped", expectedScopeReads: 1 },
    { roles: ["iam:admin", "iam:hr-admin"], isFullAdmin: true, kind: "full", expectedScopeReads: 0 },
  ] as const)("projects synchronous operation authorization for a $kind administrator", async (input) => {
    const resolveForActor = mock(async () => hrScope);
    const warn = mock();
    const policy = createAdminAuthorizationPolicy({
      logger: { warn },
      hrAdministrationScopeResolver: { resolveForActor },
    });
    const { isFullAdmin, kind, expectedScopeReads } = input;
    const authorization: AdminAuthorizedOperation = await policy.assertOperationAllowed({
      actor: actor([...input.roles]),
      operationId: "admin.employment.detail",
      operationInput: { id: 4 },
    });
    const expectedScope = isFullAdmin ? null : hrScope;

    expect(authorization.operationId).toBe("admin.employment.detail");
    expect(authorization.isFullAdmin).toBe(isFullAdmin);
    expect(authorization.hrAdministrationScope).toEqual(expectedScope);
    expect(authorization.user()).toMatchObject({ kind, organizationIds: expectedScope?.organizationIds ?? null });
    expect(authorization.employment()).toMatchObject({
      kind,
      rootOrganizationIds: expectedScope?.rootOrganizationIds ?? null,
      organizationIds: expectedScope?.organizationIds ?? null,
    });
    expect(authorization.organization()).toMatchObject({
      kind,
      rootOrganizationIds: expectedScope?.rootOrganizationIds ?? null,
      organizationIds: expectedScope?.organizationIds ?? null,
    });
    expect(authorization.organizationResponsibility().readScope).toEqual(
      isFullAdmin ? { kind: "full" } : { kind: "scoped", organizationIds: hrScope.organizationIds },
    );
    expect(authorization.capabilitySummary().visibleModules).toEqual(
      isFullAdmin
        ? [...ADMIN_MODULE_CODES]
        : ["user", "organization", "organizationResponsibility", "position", "employment"],
    );
    expect(authorization.decideOperation("admin.employment.update")).toEqual(allowed);
    expect(authorization.decideOperation("admin.clientAdmission.preview")).toEqual(isFullAdmin ? allowed : ungranted);
    expect(authorization.clientSsoAllowedActions()).toEqual({
      save: isFullAdmin,
      selectProtocol: isFullAdmin,
      setEnabled: isFullAdmin,
      rotateSecret: isFullAdmin,
      readSecret: isFullAdmin,
    });
    expect(authorization.clientAdmissionAllowedActions()).toEqual({
      save: isFullAdmin,
      preview: isFullAdmin,
      setEnabled: isFullAdmin,
    });
    expect(authorization.sessionManagementAllowedActions()).toEqual({ revoke: isFullAdmin });
    expect(resolveForActor).toHaveBeenCalledTimes(expectedScopeReads);
    expect(warn).not.toHaveBeenCalled();
  });

  test("projects Employment actions for an Organization within the authorized scope", async () => {
    const policy = createPolicy(hrScope);
    const input = { operationId: "admin.employment.detail", operationInput: { id: 4 } } as const;
    const scoped = (await policy.assertOperationAllowed({ ...input, actor: actor(["iam:hr-admin"]) })).employment();
    const full = (await policy.assertOperationAllowed({ ...input, actor: actor(["iam:admin"]) })).employment();
    const facts = { status: EmploymentStatus.Enable, userStatus: UserStatus.Enable, isPrimary: false };
    const normalActions = {
      editDescription: allowed,
      editPeriod: allowed,
      pause: allowed,
      resume: wrongState,
      end: allowed,
      transfer: allowed,
      setPrimary: allowed,
      clearPrimary: wrongState,
    };
    const outsideScope = denied("RESOURCE_OUT_OF_SCOPE");

    expect(scoped.isOrganizationInScope(11)).toBe(true);
    expect(scoped.isOrganizationInScope(20)).toBe(false);
    expect(scoped.getAllowedActionsForOrganization(11, facts)).toEqual(normalActions);
    expect(scoped.getAllowedActionsForOrganization(20, facts)).toEqual({
      editDescription: outsideScope,
      editPeriod: outsideScope,
      pause: outsideScope,
      resume: outsideScope,
      end: outsideScope,
      transfer: outsideScope,
      setPrimary: outsideScope,
      clearPrimary: outsideScope,
    });
    expect(full.isOrganizationInScope(20)).toBe(true);
    expect(full.getAllowedActionsForOrganization(20, facts)).toEqual(normalActions);
  });

  test("reuses a resolved HR scope for organization authorization and capability summary", async () => {
    const resolveForActor = mock(async () => null);
    const policy = createAdminAuthorizationPolicy({
      logger: { warn: mock() },
      hrAdministrationScopeResolver: { resolveForActor },
    });
    const hrActor = actor(["iam:hr-admin"]);

    expect(await policy.getOrganizationAuthorization(hrActor, hrScope)).toMatchObject({
      kind: "scoped",
      rootOrganizationIds: [10],
      organizationIds: [10, 11],
    });
    expect((await policy.getCapabilitySummary(hrActor, hrScope)).visibleModules).toContain("organization");
    expect((await policy.getCapabilitySummary(hrActor, null)).visibleModules).toEqual([]);
    expect(resolveForActor).not.toHaveBeenCalled();
  });

  test("fails closed when the HR role is missing, misbound, disabled, deleted, or has no structural root", async () => {
    const policy = createPolicy(null);

    expect(await policy.getCapabilitySummary(actor(["iam:hr-admin"]))).toMatchObject({
      visibleModules: [],
    });
    for (const roles of [["iam:hr-admin"], ["ordinary-role"]]) {
      expect(
        await policy.decideOperation({
          actor: actor(roles),
          operationId: "admin.user.updateStatus",
        }),
      ).toEqual(ungranted);
    }
  });

  test("preserves full administrator capabilities for a mixed-role actor", async () => {
    const resolveForActor = mock(async () => null);
    const policy = createAdminAuthorizationPolicy({
      logger: { warn: mock() },
      hrAdministrationScopeResolver: { resolveForActor },
    });
    const mixedActor = actor(["iam:admin", "iam:hr-admin"]);

    expect((await policy.getCapabilitySummary(mixedActor, null)).visibleModules).toEqual([...ADMIN_MODULE_CODES]);
    for (const roles of [["iam:admin"], ["iam:admin", "iam:hr-admin"]]) {
      const authorization = await policy.getUserAuthorization(actor(roles));
      for (const status of [UserStatus.Enable, UserStatus.Pause, UserStatus.Disable]) {
        expect(
          authorization.getAllowedActions({
            status,
            isDelete: true,
            openEmploymentOrganizationIds: [],
            endedEmploymentOrganizationIds: [],
          }),
        ).toEqual({
          editProfile: allowed,
          resetPassword: allowed,
          unlinkWecom: allowed,
          changeStatus: allowed,
          delete: allowed,
          resign: allowed,
        });
      }
    }
    expect(await policy.getOrganizationAuthorization(mixedActor, hrScope)).toMatchObject({
      kind: "full",
      rootOrganizationIds: null,
      organizationIds: null,
    });
    expect(resolveForActor).not.toHaveBeenCalled();
  });

  test("denies an unregistered operation even to the canonical full administrator", async () => {
    const policy = createPolicy();

    expect(
      await policy.decideOperation({
        actor: actor(["iam:admin"]),
        operationId: "admin.future.unregistered",
      }),
    ).toEqual(ungranted);
  });

  test("logs a structured mutation denial without resolved scope", async () => {
    const warn = mock();
    const policy = createAdminAuthorizationPolicy({
      logger: { warn },
      hrAdministrationScopeResolver: {
        resolveForActor: async () => null,
      },
    });

    const failure = await captureRejection(
      policy.assertOperationAllowed({
        actor: actor(["iam:user"]),
        operationId: "admin.user.delete",
        operationInput: { username: "zhangsan" },
      }),
    );
    expect(failure).toMatchObject({
      httpStatus: 403,
      message: "无管理端操作权限",
    });

    expect(warn).toHaveBeenCalledWith(
      {
        event: SystemLogEvent.AdminAuthorizationDenied,
        actor: { userId: 7, username: "operator" },
        action: "admin.user.delete",
        resourceType: "user",
        resourceIdentifier: "zhangsan",
        reasonCode: "ACTION_NOT_GRANTED",
      },
      "admin mutation authorization denied",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("scope");
  });

  test("denies the Client Admission preview query to HR without logging a mutation denial", async () => {
    const warn = mock();
    const resolveForActor = mock(async () => hrScope);
    const policy = createAdminAuthorizationPolicy({
      logger: { warn },
      hrAdministrationScopeResolver: { resolveForActor },
    });

    const failure = await captureRejection(
      policy.assertOperationAllowed({
        actor: actor(["iam:hr-admin"]),
        operationId: "admin.clientAdmission.preview",
        operationInput: { clientCode: "client" },
      }),
    );

    expect(failure).toBeInstanceOf(AuthzForbiddenError);
    expect(warn).not.toHaveBeenCalled();
    expect(resolveForActor).not.toHaveBeenCalled();
  });

  test.each([
    { target: { type: "session", principalSessionId: "ps-42" }, resourceIdentifier: "ps-42" },
    { target: { type: "user", userId: 42 }, resourceIdentifier: 42 },
    {
      target: {
        type: "captured",
        targets: [
          {
            kind: "userSession",
            id: "00000000-0000-4000-8000-000000000001",
            instance: "00000000-0000-4000-8000-000000000002",
            userSessionId: "00000000-0000-4000-8000-000000000001",
            subjectIdentifier: "00000000-0000-4000-8000-000000000003",
          },
        ],
      },
      resourceIdentifier: "collection",
    },
  ])("logs the expected denied session revocation target for $target.type", async ({ target, resourceIdentifier }) => {
    const warn = mock();
    const policy = createAdminAuthorizationPolicy({
      logger: { warn },
      hrAdministrationScopeResolver: { resolveForActor: async () => null },
    });

    const failure = await policy
      .assertOperationAllowed({
        actor: actor(["iam:user"]),
        operationId: "admin.sessionManagement.revokeSessions",
        operationInput: { target },
      })
      .catch((error) => error);
    expect(failure).toMatchObject({ httpStatus: 403 });
    expect(warn.mock.calls.map(([fields]) => fields.resourceIdentifier)).toEqual([resourceIdentifier]);
  });

  test("uses a safe Create identifier when the operation gate rejects Organization Responsibility input", async () => {
    const warn = mock();
    const policy = createAdminAuthorizationPolicy({
      logger: { warn },
      hrAdministrationScopeResolver: { resolveForActor: async () => null },
    });

    const failure = await policy
      .assertOperationAllowed({
        actor: actor(["iam:hr-admin"]),
        operationId: "admin.organizationResponsibility.createAssignment",
        operationInput: {
          employmentId: 999,
          orgCode: "OUTSIDE_SECRET",
        },
      })
      .catch((error) => error);

    expect(failure).toMatchObject({ httpStatus: 403 });
    expect(warn).toHaveBeenCalledWith(
      {
        event: SystemLogEvent.AdminAuthorizationDenied,
        actor: { userId: 7, username: "operator" },
        action: "admin.organizationResponsibility.createAssignment",
        resourceType: "organizationResponsibilityAssignment",
        resourceIdentifier: "create-request",
        reasonCode: "ACTION_NOT_GRANTED",
      },
      "admin mutation authorization denied",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("999");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("OUTSIDE_SECRET");
  });

  test("projects the complete Organization action map from server-side state and integrity facts", async () => {
    const authorization = await createPolicy(hrScope).getOrganizationAuthorization(actor(["iam:hr-admin"]));

    expect(authorization).toMatchObject({
      kind: "scoped",
      rootOrganizationIds: [10],
      organizationIds: [10, 11],
    });
    expect(
      authorization.getAllowedActions({
        status: OrganizationStatus.Enable,
        level: OrganizationLevel.One,
        childrenCount: 1,
        employmentCount: 0,
        hasOpenResponsibilityAssignment: false,
        hasUnmanageableOpenResponsibilityAssignment: false,
      }),
    ).toEqual({
      createChild: allowed,
      edit: allowed,
      changeStatus: allowed,
      delete: denied("INTEGRITY_GUARD_BLOCKED"),
    });
    expect(
      authorization.getAllowedActions({
        status: OrganizationStatus.Enable,
        level: OrganizationLevel.Five,
        childrenCount: 0,
        employmentCount: 1,
        hasOpenResponsibilityAssignment: true,
        hasUnmanageableOpenResponsibilityAssignment: false,
      }),
    ).toEqual({
      createChild: wrongState,
      edit: allowed,
      changeStatus: denied("INTEGRITY_GUARD_BLOCKED"),
      delete: denied("INTEGRITY_GUARD_BLOCKED"),
    });
    expect(
      authorization.getAllowedActions({
        status: OrganizationStatus.Enable,
        level: OrganizationLevel.Three,
        childrenCount: 0,
        employmentCount: 0,
        hasOpenResponsibilityAssignment: true,
        hasUnmanageableOpenResponsibilityAssignment: true,
      }),
    ).toMatchObject({
      changeStatus: denied("UNMANAGEABLE_RESPONSIBILITY_BLOCKED"),
      delete: denied("UNMANAGEABLE_RESPONSIBILITY_BLOCKED"),
    });
  });

  test("logs an out-of-scope Organization mutation and conceals existence as 404", async () => {
    const warn = mock();
    const policy = createAdminAuthorizationPolicy({
      logger: { warn },
      hrAdministrationScopeResolver: {
        resolveForActor: async () => hrScope,
      },
    });
    const authorization = await policy.getOrganizationAuthorization(actor(["iam:hr-admin"]));

    let failure: unknown;
    try {
      authorization.denyMutation({
        operationId: "admin.organization.delete",
        resourceIdentifier: "OTHER",
        reason: "RESOURCE_OUT_OF_SCOPE",
        concealExistence: true,
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toMatchObject({ httpStatus: 404 });
    expect(warn).toHaveBeenCalledWith(
      {
        event: SystemLogEvent.AdminAuthorizationDenied,
        actor: { userId: 7, username: "operator" },
        action: "admin.organization.delete",
        resourceType: "organization",
        resourceIdentifier: "OTHER",
        reasonCode: "RESOURCE_OUT_OF_SCOPE",
      },
      "admin mutation authorization denied",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("organizationIds");
  });

  test("classifies Role Assignment denials as assignment resources", () => {
    expect(ADMIN_OPERATION_REGISTRY["admin.role.assignments.create"].resourceType).toBe("roleAssignment");
    expect(ADMIN_OPERATION_REGISTRY["admin.role.assignments.updateScope"].resourceType).toBe("roleAssignment");
    expect(ADMIN_OPERATION_REGISTRY["admin.role.assignments.delete"].resourceType).toBe("roleAssignment");
  });
});
