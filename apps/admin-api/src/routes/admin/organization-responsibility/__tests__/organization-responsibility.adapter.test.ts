import { expect, mock, test } from "bun:test";
import { getAdminOperationId } from "@admin-api/lib/admin-api-adapter";
import { createAdminAuthorizationContextHandler } from "@admin-api/services/admin-authorization/admin-authorization.context";
import { createAdminAuthorizationPolicy } from "@admin-api/services/admin-authorization/admin-authorization.policy";
import { addTestAdminAuthorizationMiddleware } from "@admin-api/test/admin-authorization";
import { createErrorHandler } from "@iam/api-core/middlewares";
import { ORGANIZATION_RESPONSIBILITY_TYPE_CATALOG, OrganizationResponsibilityTypeCode } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { OrganizationResponsibilityAssignmentNotOpenError } from "@iam/domain/organization-responsibility";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";
import {
  type CreateOrganizationResponsibilityAdapterDeps,
  createOrganizationResponsibilityAdapter,
} from "../organization-responsibility.adapter";
import { createOrganizationResponsibilityRoute } from "../organization-responsibility.index";

const targetPath = "/admin/organizations/TARGET/responsibility-assignments";
const globalPath = "/admin/organization-responsibilities/assignments";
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
  app.route("/admin", createOrganizationResponsibilityRoute(adapter));
  app.all("/rpc/*", (c) =>
    fetchRequestHandler({
      endpoint: "/rpc",
      req: c.req.raw,
      router: adapter.organizationResponsibilityAdminRouter,
      createContext: async () => ({ hono: c }),
    }),
  );
  const post = (path: string, input: object = {}) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  return { app, adapter, create, change, list, search, post };
}

test("serves the catalog through both query routes and denies actors without scope", async () => {
  const route = "/admin/organization-responsibilities/types";
  const { app, post } = fixture();
  expect(await (await app.request(route)).json()).toMatchObject({ data: ORGANIZATION_RESPONSIBILITY_TYPE_CATALOG });
  expect(await (await app.request("/rpc/listTypes?input=%7B%7D")).json()).toEqual({
    result: { data: ORGANIZATION_RESPONSIBILITY_TYPE_CATALOG },
  });
  expect((await post(route)).status).toBe(404);
  expect((await fixture(["iam:user"], null).app.request(route)).status).toBe(403);
  for (const denied of [fixture(["iam:user"], null), fixture(["iam:hr-admin"], null)]) {
    expect((await denied.app.request(globalPath)).status).toBe(403);
    expect((await denied.post(targetPath, holder)).status).toBe(403);
    expect(denied.create).not.toHaveBeenCalled();
  }
});

test("maps the URL organization code and propagates the same operation ID, actor and scope", async () => {
  const { adapter, create, post } = fixture();
  const operationId = "admin.organizationResponsibility.createAssignment";
  expect(getAdminOperationId(adapter.organizationResponsibilityAssignmentCreate)).toBe(operationId);
  expect(getAdminOperationId(adapter.organizationResponsibilityAdminRouter.createAssignment)).toBe(operationId);
  const rest = await post(targetPath, holder);
  const trpc = await post("/rpc/createAssignment", { ...holder, orgCode: "TARGET" });
  expect(await rest.json()).toMatchObject({ code: 200, data: assignment });
  expect(await trpc.json()).toEqual({ result: { data: assignment } });
  expect(create).toHaveBeenCalledTimes(2);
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

test("passes scoped pagination and filters from both transport contracts", async () => {
  const { app, list, search } = fixture();
  const input = {
    targetOrganizationCode: "TARGET",
    employmentId: 7,
    typeCode: OrganizationResponsibilityTypeCode.Head,
    userText: "Holder",
    lifecycle: "all" as const,
    cursor: "41",
    limit: 10,
  };
  const query = new URLSearchParams({ ...input, userText: " Holder ", employmentId: "7", limit: "10" });
  expect(await (await app.request(`${globalPath}?${query}`)).json()).toMatchObject({ data: page });
  expect(
    await (await app.request(`/rpc/searchAssignments?${new URLSearchParams({ input: JSON.stringify(input) })}`)).json(),
  ).toEqual({ result: { data: page } });
  expect(search).toHaveBeenCalledTimes(2);
  for (const [filters, authorization] of search.mock.calls) {
    expect(filters).toEqual(input);
    expect(authorization).toMatchObject({ kind: "scoped", readScope: { organizationIds: scope.organizationIds } });
  }
  expect((await app.request(`${targetPath}?limit=1`)).status).toBe(200);
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ orgCode: "TARGET", limit: 1 }), expect.any(Object));
  expect((await app.request(`${globalPath}?pageNum=2&cursor=41`)).status).toBe(422);
});

test("maps lifecycle commands and their domain conflict through REST and tRPC", async () => {
  const { change, post } = fixture();
  for (const command of ["pause", "resume", "end"] as const) {
    expect((await post(`${globalPath}/41/${command}`)).status).toBe(200);
    expect((await post(`/rpc/${command}Assignment`, { id: 41 })).status).toBe(200);
    expect(change).toHaveBeenLastCalledWith(
      { id: 41, command },
      expect.objectContaining({ authorization: expect.objectContaining({ kind: "scoped" }) }),
    );
  }
  change.mockRejectedValue(new OrganizationResponsibilityAssignmentNotOpenError());
  const rest = await post(`${globalPath}/41/pause`);
  const trpc = await post("/rpc/pauseAssignment", { id: 41 });
  expect(rest.status).toBe(409);
  expect(trpc.status).toBe(409);
  expect(await rest.json()).toHaveProperty("code", DirectoryErrorCode.OrganizationResponsibilityAssignmentNotOpen);
  expect(await trpc.json()).toMatchObject({
    error: { data: { code: "CONFLICT", serviceCode: DirectoryErrorCode.OrganizationResponsibilityAssignmentNotOpen } },
  });
});
