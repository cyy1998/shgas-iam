import { expect, mock, test } from "bun:test";
import { createAdminAuthorizationAdapter } from "@backend/surfaces/admin/routes/admin/authorization/authorization.adapter";
import { createAdminAuthorizationPolicy } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.policy";
import { captureRejection } from "@iam/test-support/assertions";
import type { Context } from "hono";

function createContext(roles: string[]) {
  const policy = createAdminAuthorizationPolicy({
    hrAdministrationScopeResolver: {
      resolveForActor: async () =>
        roles.includes("iam:hr-admin") ? { rootOrganizationIds: [10], organizationIds: [10] } : null,
    },
    logger: { warn: mock() },
  });
  return {
    get(key: string) {
      if (key === "adminAuthorizationPolicy") return policy;
      if (key === "userId") return 7;
      if (key === "username") return "operator";
      if (key === "userDetailDto") return { roles };
      return undefined;
    },
  } as unknown as Context;
}

test("publishes the Admin Capability Summary", async () => {
  const adapter = createAdminAuthorizationAdapter();
  const context = createContext(["iam:admin"]);

  const trpcResult = await adapter.authorizationAdminRouter.createCaller({ hono: context }).capabilitySummary({});

  expect(trpcResult.visibleModules).toContain("audit");
  expect(trpcResult.visibleModules).not.toContain("systemLog");
});

test("denies the capability contract to a role with no Admin capability", async () => {
  const adapter = createAdminAuthorizationAdapter();
  const context = createContext(["iam:user"]);

  const failure = await captureRejection(
    adapter.authorizationAdminRouter.createCaller({ hono: context }).capabilitySummary({}),
  );

  expect(failure).toMatchObject({ code: "FORBIDDEN" });
});

test("publishes the HR scoped Capability Summary", async () => {
  const adapter = createAdminAuthorizationAdapter();
  const context = createContext(["iam:hr-admin"]);

  const trpcResult = await adapter.authorizationAdminRouter.createCaller({ hono: context }).capabilitySummary({});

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
