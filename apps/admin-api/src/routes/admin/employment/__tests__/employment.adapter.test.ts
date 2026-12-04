import { expect, mock, test } from "bun:test";
import { getAdminOperationId } from "@admin-api/lib/admin-api-adapter";
import {
  EmploymentAlreadyExistsError,
  EmploymentNotEditableError,
  EmploymentNotFoundError,
} from "@admin-api/services/employment/contracts";
import { unexpectedTestCall } from "@admin-api/test/fakes";
import { createErrorHandler } from "@iam/api-core/middlewares";
import { EmploymentStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { Context, Hono } from "hono";
import {
  addTestAdminAuthorizationMiddleware,
  testAdminAuthorizationPolicy,
} from "../../../../testing/admin-authorization";
import { type CreateEmploymentAdapterDeps, createEmploymentAdapter } from "../employment.adapter";
import { createEmploymentRoute } from "../employment.index";

function fixture(overrides: Partial<CreateEmploymentAdapterDeps> = {}) {
  const adapter = createEmploymentAdapter({
    employmentService: {
      getEmploymentDetailByIdForAdmin: unexpectedTestCall,
      searchEmploymentsFuzzyForAdmin: unexpectedTestCall,
    },
    changeEmploymentAvailability: { execute: unexpectedTestCall },
    createEmployment: { execute: unexpectedTestCall },
    endEmployment: { execute: unexpectedTestCall },
    managePrimaryEmployment: { execute: unexpectedTestCall },
    resignUser: { execute: unexpectedTestCall },
    transferEmployment: { execute: unexpectedTestCall },
    updateEmployment: { execute: unexpectedTestCall },
    ...overrides,
  });
  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app);
  app.onError(createErrorHandler({ error() {}, warn() {}, info() {} }));
  app.route("/admin", createEmploymentRoute(adapter));
  const hono = new Context(new Request("http://localhost"));
  hono.set("adminAuthorizationPolicy", testAdminAuthorizationPolicy);
  hono.set("userId", 1);
  hono.set("username", "admin");
  hono.set("userDetailDto", { roles: ["iam:admin"] });
  const caller = adapter.employmentAdminRouter.createCaller({ hono });
  const request = (suffix: string, body?: object) =>
    app.request(`/admin/employments${suffix}`, {
      method: "POST",
      ...(body && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
  return { adapter, caller, request };
}

test("REST and tRPC map legacy organization codes under the same create operation ID", async () => {
  const created = { changed: true, result: { id: 10 } };
  const execute = mock(async () => created);
  const { adapter, caller, request } = fixture({ createEmployment: { execute } });
  expect(getAdminOperationId(adapter.employmentsCreate)).toBe("admin.employment.create");
  expect(getAdminOperationId(adapter.employmentAdminRouter.create)).toBe("admin.employment.create");
  const input = {
    username: "worker",
    deptOrgCode: "ORG",
    companyOrgCode: "COMPANY",
    posCode: "DEV",
    isPrimary: false,
    startTime: "2020-01-01",
    endTime: "2020-02-01",
  };
  const rest = await request("", input);
  expect(rest.status).toBe(200);
  expect(await rest.json()).toEqual({ code: 200, data: created, message: "success" });
  expect(await caller.create(input)).toEqual(created);

  const { deptOrgCode, companyOrgCode, ...details } = input;
  const mapped = { ...details, orgCode: deptOrgCode, expectedAncestorOrgCode: companyOrgCode, description: undefined };
  expect(execute).toHaveBeenCalledTimes(2);
  for (const call of [1, 2]) {
    expect(execute).toHaveBeenNthCalledWith(
      call,
      mapped,
      expect.objectContaining({
        auditContext: expect.objectContaining({ actorType: "admin" }),
      }),
    );
  }
});

test.each([true, false])("both transports preserve changed=%s for Set and Clear Primary", async (changed) => {
  const outcome = { changed, result: null };
  const { caller, request } = fixture({ managePrimaryEmployment: { execute: async () => outcome } });
  expect(await caller.setPrimary({ id: 4 })).toEqual(outcome);
  expect(await caller.clearPrimary({ id: 4 })).toEqual(outcome);
  for (const command of ["set-primary", "clear-primary"]) {
    const rest = await request(`/4/${command}`);
    expect(rest.status).toBe(200);
    expect(await rest.json()).toMatchObject({ code: 200, data: outcome });
  }
});

const transfer = { newOrgCode: "ORG", newPosCode: "POS", isPrimary: false };

test.each([
  [new EmploymentNotFoundError(), 404, "NOT_FOUND"],
  [new EmploymentNotEditableError(), 409, "CONFLICT"],
  [new EmploymentAlreadyExistsError(), 409, "CONFLICT"],
] as const)("preserves lifecycle failure %s in REST and tRPC", async (error, status, code) => {
  const execute = async () => {
    throw error;
  };
  const { caller, request } = fixture({ managePrimaryEmployment: { execute }, transferEmployment: { execute } });
  expect(await captureRejection(caller.setPrimary({ id: 4 }))).toMatchObject({ code });
  expect(await captureRejection(caller.transfer({ id: 4, data: transfer }))).toMatchObject({ code });
  for (const [suffix, body] of [
    ["/4/set-primary", undefined],
    ["/4/transfer", transfer],
  ] as const) {
    const response = await request(suffix, body);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code: error.code, data: null });
  }
});

test("rejects lifecycle fields on generic edits and requires an explicit transfer Primary choice", async () => {
  const { caller } = fixture();
  for (const data of [{ status: EmploymentStatus.Enable }, { isPrimary: true }]) {
    expect(await captureRejection(caller.update({ id: 4, data } as never))).toMatchObject({ code: "BAD_REQUEST" });
  }
  for (const data of [
    { ...transfer, isPrimary: undefined },
    { ...transfer, inheritPrimary: true },
  ]) {
    expect(await captureRejection(caller.transfer({ id: 4, data } as never))).toMatchObject({ code: "BAD_REQUEST" });
  }
});
