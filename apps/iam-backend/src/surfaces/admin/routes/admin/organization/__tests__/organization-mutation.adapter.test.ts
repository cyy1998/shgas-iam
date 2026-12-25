import { expect, mock, test } from "bun:test";
import type { AdminBindings } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { mountAdminRpc, readAdminResult, requestAdminMutation } from "@backend/surfaces/admin/testing/admin-rpc";
import { unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { Hono } from "hono";
import { addTestAdminAuthorizationMiddleware } from "../../../../testing/admin-authorization";
import { createOrganizationAdapter } from "../organization.adapter";

function fixture() {
  const statusResult = { changed: false, result: null };
  const updateOrganizationStatus = mock(async () => statusResult);
  const setOrganization = mock(unexpectedTestCall);
  const adapter = createOrganizationAdapter({
    organizationService: {
      searchOrganizationsForAdmin: unexpectedTestCall,
      getOrganizationChildrenForAdmin: unexpectedTestCall,
      getOrganizationSelectorNodesForAdmin: unexpectedTestCall,
      getOrganizationDetailByCodeForAdmin: unexpectedTestCall,
      updateOrganization: unexpectedTestCall,
      deleteOrganization: unexpectedTestCall,
      previewDelete: unexpectedTestCall,
      confirmDelete: unexpectedTestCall,
      updateOrganizationStatus,
      setOrganization,
    },
  });
  const app = new Hono<AdminBindings>();
  addTestAdminAuthorizationMiddleware(app);
  mountAdminRpc(app, { organization: adapter.organizationAdminRouter });
  const request = (procedure: string, data: object) =>
    requestAdminMutation(app, `admin.organization.${procedure}`, data);
  return { request, updateOrganizationStatus, setOrganization };
}

test.each([
  { orgCode: "   " },
  { orgName: "   " },
  { status: OrganizationStatus.Pause },
  { status: OrganizationStatus.Disable },
])("rejects an invalid initial Organization field (%j)", async (invalid) => {
  const { request, setOrganization } = fixture();
  const response = await request("create", {
    orgCode: "ORG",
    orgName: "Organization",
    orgType: OrganizationType.Company,
    ...invalid,
  });
  expect(response.status).toBe(400);
  expect(setOrganization).not.toHaveBeenCalled();
});

test("Organization status preserves an unchanged result", async () => {
  const { request, updateOrganizationStatus } = fixture();
  const response = await request("updateStatus", { orgCode: "ORG", status: OrganizationStatus.Enable });
  expect(response.status).toBe(200);
  expect(await readAdminResult(response)).toEqual({ changed: false, result: null });
  expect(updateOrganizationStatus).toHaveBeenCalledWith(
    "ORG",
    OrganizationStatus.Enable,
    expect.objectContaining({ actorUserId: 1 }),
    expect.objectContaining({ kind: "full" }),
  );
});

test.each([
  { targetId: 7 },
  { version: "b".repeat(64) },
  { targetId: 7, version: "old" },
  { targetId: 7, version: "b".repeat(64), employmentIds: [1, 2] },
])("rejects incomplete confirmations and client-selected relationships (%j)", async (input) => {
  const { request } = fixture();
  const response = await request("confirmDelete", { orgCode: "ORG", ...input });
  expect(response.status).toBe(400);
});
