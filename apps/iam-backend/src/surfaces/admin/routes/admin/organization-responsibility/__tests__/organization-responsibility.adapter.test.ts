import { expect, mock, test } from "bun:test";
import { OrganizationResponsibilityAssignmentNotOpenError } from "@backend/directory/domain/organization-responsibility";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { getAdminOperationId } from "@backend/surfaces/admin/lib/admin-api-adapter";
import { createAdminAuthorizationContextHandler } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.context";
import { createAdminAuthorizationPolicy } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.policy";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import {
  mountAdminRpc,
  readAdminResult,
  requestAdminMutation,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import { ORGANIZATION_RESPONSIBILITY_TYPE_CATALOG, OrganizationResponsibilityTypeCode } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { Hono } from "hono";
import {
  type CreateOrganizationResponsibilityAdapterDeps,
  createOrganizationResponsibilityAdapter,
} from "../organization-responsibility.adapter";

const scope = { rootOrganizationIds: [10, 20], organizationIds: [10, 11, 20, 21] };
const assignment = { changed: true, result: { id: 41 } };
const holder = { employmentId: 7, typeCode: OrganizationResponsibilityTypeCode.Head };
const page = { items: [], nextCursor: "40" };

function fixture(roles = ["iam:hr-admin"], hrScope: typeof scope | null = scope) {
  const create = mock<CreateOrganizationResponsibilityAdapterDeps["createAssignment"]["execute"]>(
    async () => assignment,
  );
  const change = mock<CreateOrganizationResponsibilityAdapterDeps["manageAssignmentLifecycle"]["execute"]>(
    async () => ({ changed: true, result: null }),
  );
  const list = mock<CreateOrganizationResponsibilityAdapterDeps["service"]["listAssignments"]>(async () => page);
  const search = mock<CreateOrganizationResponsibilityAdapterDeps["service"]["searchAssignments"]>(async () => page);
  const detail = mock<CreateOrganizationResponsibilityAdapterDeps["service"]["detailAssignment"]>(async () => {
    throw new Error("Unexpected Assignment detail lookup");
  });
  const adapter = createOrganizationResponsibilityAdapter({
    createAssignment: { execute: create },
    manageAssignmentLifecycle: { execute: change },
    service: { listAssignments: list, searchAssignments: search, detailAssignment: detail },
  });
  const policy = createAdminAuthorizationPolicy({
    hrAdministrationScopeResolver: { resolveForActor: async () => hrScope },
    logger: { warn() {} },
  });
  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app, roles, { userId: 7, username: "hr-reader" });
  app.use("*", createAdminAuthorizationContextHandler(policy));
  app.onError(createErrorHandler({ info() {}, warn() {}, error() {} }));
  mountAdminRpc(app, { organizationResponsibility: adapter.organizationResponsibilityAdminRouter });
  const query = (procedure: string, input: object = {}) =>
    requestAdminQuery(app, `admin.organizationResponsibility.${procedure}`, input);
  const mutate = (procedure: string, input: object) =>
    requestAdminMutation(app, `admin.organizationResponsibility.${procedure}`, input);
  return { adapter, create, change, list, search, query, mutate };
}

test("serves the catalog and denies actors without scope", async () => {
  const { query, mutate } = fixture();
  expect(await readAdminResult(await query("listTypes"))).toEqual(ORGANIZATION_RESPONSIBILITY_TYPE_CATALOG);
  expect((await mutate("listTypes", {})).status).toBe(405);
  expect((await fixture(["iam:user"], null).query("listTypes")).status).toBe(403);
  for (const denied of [fixture(["iam:user"], null), fixture(["iam:hr-admin"], null)]) {
    expect((await denied.query("searchAssignments")).status).toBe(403);
    expect((await denied.mutate("createAssignment", { ...holder, orgCode: "TARGET" })).status).toBe(403);
    expect(denied.create).not.toHaveBeenCalled();
  }
});

test("propagates the operation ID, actor and scope when creating an assignment", async () => {
  const { adapter, create, mutate } = fixture();
  const operationId = "admin.organizationResponsibility.createAssignment";
  expect(getAdminOperationId(adapter.organizationResponsibilityAdminRouter.createAssignment)).toBe(operationId);
  expect(await readAdminResult(await mutate("createAssignment", { ...holder, orgCode: "TARGET" }))).toEqual(assignment);
  expect(create).toHaveBeenCalledTimes(1);
  for (const args of create.mock.calls) {
    expect(args).toEqual([
      { ...holder, targetOrganizationCode: "TARGET" },
      expect.objectContaining({
        auditContext: expect.objectContaining({ actorUserId: 7, actorUsername: "hr-reader" }),
        authorization: expect.objectContaining({ kind: "scoped" }),
      }),
    ]);
  }
});

test("passes scoped pagination and filters", async () => {
  const { query, list, search } = fixture();
  const input = {
    targetOrganizationCode: "TARGET",
    employmentId: 7,
    typeCode: OrganizationResponsibilityTypeCode.Head,
    userText: "Holder",
    lifecycle: "all" as const,
    cursor: "41",
    limit: 10,
  };
  expect(await readAdminResult(await query("searchAssignments", { ...input, userText: " Holder " }))).toEqual(page);
  expect(search).toHaveBeenCalledTimes(1);
  for (const [filters, authorization] of search.mock.calls) {
    expect(filters).toEqual(input);
    expect(authorization).toMatchObject({ kind: "scoped", readScope: { organizationIds: scope.organizationIds } });
  }
  expect((await query("listAssignments", { orgCode: "TARGET", limit: 1 })).status).toBe(200);
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ orgCode: "TARGET", limit: 1 }), expect.any(Object));
  expect((await query("searchAssignments", { pageNum: 2, cursor: "41" })).status).toBe(400);
});

test("maps lifecycle commands and their domain conflict over tRPC", async () => {
  const { change, mutate } = fixture();
  for (const command of ["pause", "resume", "end"] as const) {
    expect((await mutate(`${command}Assignment`, { id: 41 })).status).toBe(200);
    expect(change).toHaveBeenLastCalledWith(
      { id: 41, command },
      expect.objectContaining({ authorization: expect.objectContaining({ kind: "scoped" }) }),
    );
  }
  change.mockRejectedValue(new OrganizationResponsibilityAssignmentNotOpenError());
  const trpc = await mutate("pauseAssignment", { id: 41 });
  expect(trpc.status).toBe(409);
  expect(await trpc.json()).toMatchObject({
    error: { data: { code: "CONFLICT", serviceCode: DirectoryErrorCode.OrganizationResponsibilityAssignmentNotOpen } },
  });
});
