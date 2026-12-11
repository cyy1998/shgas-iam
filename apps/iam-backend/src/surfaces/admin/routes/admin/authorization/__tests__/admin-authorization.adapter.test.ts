import { expect, mock, test } from "bun:test";
import { createAdminAuthorizationPolicy } from "@backend/directory/authorization/admin";
import { createAdminAuthorizationAdapter } from "@backend/surfaces/admin/routes/admin/authorization/authorization.adapter";
import { createTestAdminCallerContext } from "@backend/surfaces/admin/testing/admin-authorization";
import { captureRejection } from "@iam/test-support/assertions";

function createContext(roles: string[]) {
  const policy = createAdminAuthorizationPolicy({
    hrAdministrationScopeResolver: {
      resolveForActor: async () =>
        roles.includes("iam:hr-admin") ? { rootOrganizationIds: [10], organizationIds: [10] } : null,
    },
    logger: { warn: mock() },
  });
  return createTestAdminCallerContext({
    roles,
    actor: { userId: 7, username: "operator" },
    authorizationPolicy: policy,
  });
}

test("publishes the Admin Capability Summary", async () => {
  const adapter = createAdminAuthorizationAdapter();
  const context = createContext(["iam:admin"]);

  const trpcResult = await adapter.authorizationAdminRouter.createCaller(context).capabilitySummary({});

  expect(trpcResult.visibleModules).toContain("audit");
  expect(trpcResult.visibleModules).not.toContain("systemLog");
});

test("denies the capability contract to a role with no Admin capability", async () => {
  const adapter = createAdminAuthorizationAdapter();
  const context = createContext(["iam:user"]);

  const failure = await captureRejection(adapter.authorizationAdminRouter.createCaller(context).capabilitySummary({}));

  expect(failure).toMatchObject({ code: "FORBIDDEN" });
});

test("publishes the HR scoped Capability Summary", async () => {
  const adapter = createAdminAuthorizationAdapter();
  const context = createContext(["iam:hr-admin"]);

  const trpcResult = await adapter.authorizationAdminRouter.createCaller(context).capabilitySummary({});

  expect(trpcResult.visibleModules).toEqual([
    "user",
    "organization",
    "organizationResponsibility",
    "position",
    "employment",
  ]);
  expect(trpcResult.collectionActions.organizationResponsibility.create).toEqual({
    allowed: true,
    reason: null,
  });
  expect(trpcResult.collectionActions.employment.create).toEqual({
    allowed: true,
    reason: null,
  });
  expect(trpcResult.collectionActions.organization.createRoot).toEqual({
    allowed: false,
    reason: "ACTION_NOT_GRANTED",
  });
  expect(trpcResult.collectionActions.position).toEqual({
    create: { allowed: false, reason: "ACTION_NOT_GRANTED" },
    edit: { allowed: false, reason: "ACTION_NOT_GRANTED" },
    changeStatus: { allowed: false, reason: "ACTION_NOT_GRANTED" },
    delete: { allowed: false, reason: "ACTION_NOT_GRANTED" },
  });
});
