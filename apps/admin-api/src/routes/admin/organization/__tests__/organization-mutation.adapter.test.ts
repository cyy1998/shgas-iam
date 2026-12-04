import { expect, mock, test } from "bun:test";
import { unexpectedTestCall } from "@admin-api/test/fakes";
import { OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { Hono } from "hono";
import { addTestAdminAuthorizationMiddleware } from "../../../../testing/admin-authorization";
import { createOrganizationAdapter } from "../organization.adapter";
import { createOrganizationRoute } from "../organization.index";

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
      updateOrganizationStatus,
      setOrganization,
    },
  });
  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app);
  app.route("/admin", createOrganizationRoute(adapter));
  const request = (method: string, suffix: string, body: object) =>
    app.request(`/admin/organizations${suffix}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return { request, updateOrganizationStatus, setOrganization };
}

test.each([
  { orgCode: "   " },
  { orgName: "   " },
  { status: OrganizationStatus.Pause },
  { status: OrganizationStatus.Disable },
])("REST rejects an invalid initial Organization field (%j)", async (invalid) => {
  const { request, setOrganization } = fixture();
  const response = await request("POST", "", {
    orgCode: "ORG",
    orgName: "Organization",
    orgType: OrganizationType.Company,
    ...invalid,
  });
  expect(response.status).toBe(422);
  expect(setOrganization).not.toHaveBeenCalled();
});

test("REST Organization status maps the URL and body and preserves an unchanged result", async () => {
  const { request, updateOrganizationStatus } = fixture();
  const response = await request("PATCH", "/ORG/status", { status: OrganizationStatus.Enable });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ code: 200, data: { changed: false, result: null }, message: "success" });
  expect(updateOrganizationStatus).toHaveBeenCalledWith(
    "ORG",
    OrganizationStatus.Enable,
    expect.objectContaining({ actorUserId: 1 }),
    expect.objectContaining({ kind: "full" }),
  );
});
