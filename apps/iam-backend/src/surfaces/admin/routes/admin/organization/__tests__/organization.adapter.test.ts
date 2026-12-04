import { describe, expect, mock, test } from "bun:test";
import { createOrganizationAdapter } from "@backend/surfaces/admin/routes/admin/organization/organization.adapter";
import { createAdminAuthorizationPolicy } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.policy";
import { unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import type { Context } from "hono";

function createContext(roles: string[] = ["iam:hr-admin"]) {
  const policy = createAdminAuthorizationPolicy({
    hrAdministrationScopeResolver: {
      resolveForActor: async () => ({
        rootOrganizationIds: [10, 20],
        organizationIds: [10, 11, 20, 21],
      }),
    },
    logger: { warn: mock() },
  });
  return {
    req: {
      header: () => undefined,
    },
    get(key: string) {
      if (key === "adminAuthorizationPolicy") return policy;
      if (key === "userId") return 7;
      if (key === "username") return "operator";
      if (key === "userDetailDto") return { roles };
      return undefined;
    },
  } as unknown as Context;
}

describe("admin Organization adapter", () => {
  test("passes server-resolved HR scope to every Organization query and mutation", async () => {
    const service = {
      searchOrganizationsForAdmin: mock(async () => ({
        result: [],
        total: 0,
        pageNum: 1,
        pageSize: 10,
        pages: 0,
      })),
      getOrganizationChildrenForAdmin: mock(async () => ({
        result: [],
        total: 0,
        pageNum: 1,
        pageSize: 20,
        pages: 0,
      })),
      getOrganizationSelectorNodesForAdmin: mock(async () => []),
      getOrganizationDetailByCodeForAdmin: unexpectedTestCall,
      setOrganization: mock(async () => true),
      updateOrganization: mock(async () => true),
      updateOrganizationStatus: mock(async () => true),
      deleteOrganization: mock(async () => true),
    };
    const adapter = createOrganizationAdapter({ organizationService: service } as never);
    const caller = adapter.organizationAdminRouter.createCaller({ hono: createContext() });
    const searchInput = {
      conditions: { fuzzyConditions: {}, exactConditions: {} },
      pageNum: 1,
      pageSize: 10,
    };

    await caller.search(searchInput);
    await caller.children({ parentOrgCode: null, pageNum: 1, pageSize: 20 });
    await caller.selector({ pageSize: 50 });
    await caller.create({
      orgCode: "CHILD",
      orgName: "Child",
      orgType: OrganizationType.Department,
      parentCode: "ROOT-A",
      status: OrganizationStatus.Enable,
    });
    await caller.update({
      orgCode: "ROOT-A",
      data: { orgName: "Renamed" },
    });
    await caller.updateStatus({
      orgCode: "ROOT-A",
      status: OrganizationStatus.Pause,
    });
    await caller.delete({ orgCode: "ROOT-A" });

    const scoped = expect.objectContaining({
      kind: "scoped",
      rootOrganizationIds: [10, 20],
      organizationIds: [10, 11, 20, 21],
    });
    expect(service.searchOrganizationsForAdmin).toHaveBeenCalledWith(searchInput, scoped);
    expect(service.getOrganizationChildrenForAdmin).toHaveBeenCalledWith(null, 1, 20, scoped);
    expect(service.getOrganizationSelectorNodesForAdmin).toHaveBeenCalledWith({ pageSize: 50 }, scoped);
    expect(service.setOrganization).toHaveBeenCalledWith(
      expect.objectContaining({ parentCode: "ROOT-A" }),
      expect.anything(),
      scoped,
    );
    expect(service.updateOrganization).toHaveBeenCalledWith(
      "ROOT-A",
      { orgName: "Renamed" },
      expect.anything(),
      scoped,
    );
    expect(service.updateOrganizationStatus).toHaveBeenCalledWith(
      "ROOT-A",
      OrganizationStatus.Pause,
      expect.anything(),
      scoped,
    );
    expect(service.deleteOrganization).toHaveBeenCalledWith("ROOT-A", expect.anything(), scoped);
  });

  test("rejects a direct reparent payload before invoking the Organization service", async () => {
    const updateOrganization = mock(async () => true);
    const adapter = createOrganizationAdapter({
      organizationService: { updateOrganization },
    } as never);
    const caller = adapter.organizationAdminRouter.createCaller({ hono: createContext() });

    const failure = await captureRejection(
      caller.update({
        orgCode: "ROOT-A",
        data: { parentCode: "ROOT-B" },
      } as never),
    );

    expect(failure).toBeDefined();
    expect(updateOrganization).not.toHaveBeenCalled();
  });
});
