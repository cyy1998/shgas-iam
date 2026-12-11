import { describe, expect, mock, test } from "bun:test";
import { createAdminAuthorizationPolicy } from "@backend/directory/authorization/admin";
import type { AdminBindings } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { type CreateUserAdapterDeps, createUserAdapter } from "@backend/surfaces/admin/routes/admin/user/user.adapter";
import { createTestAdminCallerContext } from "@backend/surfaces/admin/testing/admin-authorization";
import { mountAdminRpc, readAdminResult, requestAdminMutation } from "@backend/surfaces/admin/testing/admin-rpc";
import { unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { EmploymentStatus, OrganizationLevel, OrganizationType, UserStatus, UserType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { Hono } from "hono";
import { addTestAdminAuthorizationMiddleware } from "../../../../testing/admin-authorization";

const createdAt = new Date("2026-01-01T00:00:00.000Z");
const allowed = { allowed: true, reason: null } as const;

function createContext(
  roles: string[],
  resolveForActor = mock(async () =>
    roles.includes("iam:hr-admin") ? { rootOrganizationIds: [10], organizationIds: [10] } : null,
  ),
  warn = mock(),
) {
  const policy = createAdminAuthorizationPolicy({
    hrAdministrationScopeResolver: { resolveForActor },
    logger: { warn },
  });
  return createTestAdminCallerContext({
    roles,
    actor: { userId: 7, username: "operator" },
    authorizationPolicy: policy,
  });
}

function userDetail(employments: ReturnType<typeof employment>[]) {
  return {
    id: 42,
    username: "target",
    wxId: null,
    name: "Target User",
    mobile: "13800000001",
    userType: UserType.Formal,
    orderNum: 1,
    status: UserStatus.Enable,
    isDelete: false,
    createTime: createdAt,
    updateTime: createdAt,
    employments,
    roleNames: {},
    roles: [],
  };
}

function employment(id: number, orgId: number, status: EmploymentStatus) {
  const node = {
    id: orgId,
    orgCode: `ORG-${orgId}`,
    orgName: `Organization ${orgId}`,
    orgType: OrganizationType.Department,
    level: OrganizationLevel.Two,
    parentId: 10,
    isVirtual: false,
    isEntity: true,
    pathIndex: 0,
    distanceToAssignedOrg: 0,
  };
  return {
    id,
    userId: 42,
    orgId,
    posId: 3,
    isPrimary: false,
    status,
    startTime: "2026-01-01",
    endTime: status === EmploymentStatus.Disable ? "2026-01-02" : null,
    description: null,
    isDelete: false,
    createTime: createdAt,
    updateTime: createdAt,
    user: { id: 42, username: "target", name: "Target User", mobile: null, wxId: null },
    organization: { assignedOrg: node, fullOrgPath: [node], companyNodes: [] },
    position: { id: 3, posCode: "DEV", posName: "Developer" },
    roleNames: {},
    roles: [],
  };
}

function fixture(overrides: Partial<CreateUserAdapterDeps["userService"]>) {
  return createUserAdapter({
    random: { password: unexpectedTestCall },
    userService: {
      deleteUser: unexpectedTestCall,
      getUserDetailByUsernameForAdmin: unexpectedTestCall,
      listWecomExternalBindings: unexpectedTestCall,
      resetPasswordByUsername: unexpectedTestCall,
      searchUsersFuzzyForAdmin: unexpectedTestCall,
      setUserForAdmin: unexpectedTestCall,
      unlinkWecom: unexpectedTestCall,
      unlinkWecomExternalBinding: unexpectedTestCall,
      updateUser: unexpectedTestCall,
      updateUserStatus: unexpectedTestCall,
      ...overrides,
    },
  });
}

describe("admin User adapter authorization projection", () => {
  test("adds Employment management actions only for in-scope Open rows", async () => {
    const resolveForActor = mock(async () => ({
      rootOrganizationIds: [10],
      organizationIds: [10],
    }));
    const adapter = fixture({
      getUserDetailByUsernameForAdmin: async () =>
        userDetail([
          employment(1, 10, EmploymentStatus.Enable),
          employment(2, 20, EmploymentStatus.Pause),
          employment(3, 10, EmploymentStatus.Disable),
        ]),
    });

    const result = await adapter.userAdminRouter
      .createCaller(createContext(["iam:hr-admin"], resolveForActor))
      .detail({ username: "target" });

    expect(result.employments.map((item) => item.managementPath)).toEqual(["/employments?employmentId=1", null, null]);
    expect(result.employments[0]?.allowedActions).toMatchObject({
      pause: allowed,
      end: allowed,
      transfer: allowed,
      setPrimary: allowed,
    });
    expect(result.employments[1]?.allowedActions.transfer).toEqual({
      allowed: false,
      reason: "RESOURCE_OUT_OF_SCOPE",
    });
    expect(result.employments[2]?.allowedActions.transfer).toEqual({
      allowed: false,
      reason: "RESOURCE_STATE_NOT_ACTIONABLE",
    });
    expect(resolveForActor).toHaveBeenCalledTimes(1);
  });

  test.each([true, false])("preserves changed=%s for User status and deletion", async (changed) => {
    const outcome = { changed, result: null };
    const adapter = fixture({ updateUserStatus: async () => outcome, deleteUser: async () => outcome });
    const app = new Hono<AdminBindings>();
    addTestAdminAuthorizationMiddleware(app);
    mountAdminRpc(app, { user: adapter.userAdminRouter });
    const caller = adapter.userAdminRouter.createCaller(createContext(["iam:admin"]));
    expect(await caller.updateStatus({ username: "target", status: UserStatus.Pause })).toEqual(outcome);
    expect(await caller.delete({ username: "target" })).toEqual(outcome);
    const status = await requestAdminMutation(app, "admin.user.updateStatus", {
      username: "target",
      status: UserStatus.Pause,
    });
    const deleted = await requestAdminMutation(app, "admin.user.delete", { username: "target" });
    for (const response of [status, deleted]) {
      expect(response.status).toBe(200);
      expect(await readAdminResult(response)).toEqual(outcome);
    }
  });

  test("returns 403 and logs a direct HR status denial through the adapter", async () => {
    const warn = mock();
    const adapter = fixture({
      updateUserStatus: async (username, _status, _auditContext, authorization) => {
        if (!authorization) return unexpectedTestCall();
        return authorization.denyMutation({
          operationId: "admin.user.updateStatus",
          resourceIdentifier: username,
          reason: "USER_HAS_OUT_OF_SCOPE_OPEN_EMPLOYMENT",
        });
      },
    });
    const failure = await captureRejection(
      adapter.userAdminRouter
        .createCaller(createContext(["iam:hr-admin"], undefined, warn))
        .updateStatus({ username: "target", status: UserStatus.Disable }),
    );

    expect(failure).toMatchObject({ code: "FORBIDDEN" });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "admin.user.updateStatus",
        resourceType: "user",
        resourceIdentifier: "target",
        reasonCode: "USER_HAS_OUT_OF_SCOPE_OPEN_EMPLOYMENT",
      }),
      "admin mutation authorization denied",
    );
  });

  test("validates each HR update in a batch even when sharing the request scope", async () => {
    const updateUser = mock(async (..._args: unknown[]) => ({ changed: true, result: null }));
    const adapter = fixture({ updateUser });
    const resolveForActor = mock(async () => ({ rootOrganizationIds: [10], organizationIds: [10] }));
    const authorizationPolicy = createAdminAuthorizationPolicy({
      hrAdministrationScopeResolver: { resolveForActor },
      logger: { warn: mock() },
    });
    const app = new Hono<AdminBindings>();
    addTestAdminAuthorizationMiddleware(app, { roles: ["iam:hr-admin"] });
    mountAdminRpc(app, { user: adapter.userAdminRouter }, { authorizationPolicy });

    const response = await app.request("/rpc/admin.user.update,admin.user.update?batch=1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        0: { username: "target", data: { name: "Allowed" } },
        1: { username: "target", data: { status: UserStatus.Pause } },
      }),
    });
    expect(response.status).toBe(207);
    expect(await response.json()).toMatchObject([
      { result: { data: { changed: true, result: null } } },
      { error: { data: { code: "FORBIDDEN" } } },
    ]);
    expect(resolveForActor).toHaveBeenCalledTimes(1);
    expect(updateUser).toHaveBeenCalledTimes(1);
  });
});
