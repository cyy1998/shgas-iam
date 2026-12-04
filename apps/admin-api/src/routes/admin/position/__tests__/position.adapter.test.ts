import { expect, mock, test } from "bun:test";
import { createPositionService } from "@admin-api/services/position/position.service";
import { employmentPosition, employmentRecord } from "@admin-api/test/employment";
import { unexpectedTestCall } from "@admin-api/test/fakes";
import { PositionStatus } from "@iam/contracts-core";
import { Context, Hono } from "hono";
import {
  addTestAdminAuthorizationMiddleware,
  testAdminAuthorizationPolicy,
} from "../../../../testing/admin-authorization";
import { createPositionAdapter } from "../position.adapter";
import { createPositionRoute } from "../position.index";

test("REST and tRPC return a paginated Position VO with an active member count", async () => {
  const position = {
    ...employmentPosition,
    posCode: "SRE",
    posName: "Site Reliability Engineer",
    status: PositionStatus.Pause,
    description: "Platform operations",
  };
  const searchPositionsFuzzy = mock(async () => [
    { ...employmentPosition, id: 1, employments: [] },
    {
      ...position,
      employments: [
        { ...employmentRecord, id: 11 },
        { ...employmentRecord, id: 12 },
      ],
    },
  ]);
  const adapter = createPositionAdapter({
    positionService: createPositionService({
      positionRepository: { searchPositionsFuzzy, getPositionDetailByCode: unexpectedTestCall },
      customAttributeDefinitions: { list: unexpectedTestCall },
      uow: { transaction: unexpectedTestCall },
    }),
  });
  const query = {
    conditions: {
      fuzzyConditions: { text: "engineer" },
      exactConditions: { statuses: [PositionStatus.Enable, PositionStatus.Pause] },
    },
    pageNum: 2,
    pageSize: 1,
  };
  const { customAttributes: _customAttributes, ...publicPosition } = position;
  const expected = {
    result: [{ ...publicPosition, statusText: "暂停", memberNumber: 2 }],
    total: 2,
    pageNum: 2,
    pageSize: 1,
    pages: 2,
  };

  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app);
  app.route("/admin", createPositionRoute(adapter));
  const response = await app.request("/admin/positions/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(query),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    code: 200,
    data: JSON.parse(JSON.stringify(expected)),
    message: "success",
  });

  const hono = new Context(new Request("http://localhost"));
  hono.set("adminAuthorizationPolicy", testAdminAuthorizationPolicy);
  hono.set("userId", 1);
  hono.set("username", "admin");
  hono.set("userDetailDto", { roles: ["iam:admin"] });
  expect(await adapter.positionAdminRouter.createCaller({ hono }).search(query)).toEqual(expected);
});
