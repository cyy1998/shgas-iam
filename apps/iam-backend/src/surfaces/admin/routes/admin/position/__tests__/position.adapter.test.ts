import { expect, mock, test } from "bun:test";
import { employmentPosition, employmentRecord } from "@backend/directory/employment/__tests__/fixture";
import { createPositionQueries } from "@backend/directory/position/admin-queries";
import { mountAdminRpc, readAdminResult, requestAdminQuery } from "@backend/surfaces/admin/testing/admin-rpc";
import { unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { PositionStatus } from "@iam/contracts-core";
import { Context, Hono } from "hono";
import {
  addTestAdminAuthorizationMiddleware,
  testAdminAuthorizationPolicy,
} from "../../../../testing/admin-authorization";
import { createPositionAdapter } from "../position.adapter";

test("returns a paginated Position VO with an active member count", async () => {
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
    positionService: {
      ...createPositionQueries({
        positionRepository: {
          searchPositionsFuzzy,
          getPositionDetailByCode: unexpectedTestCall,
          getPositionByCode: unexpectedTestCall,
          lockPositionByCode: unexpectedTestCall,
          setPosition: unexpectedTestCall,
          updatePositionByCode: unexpectedTestCall,
          softDeletePositionByCode: unexpectedTestCall,
          countOpenEmploymentsByPosCode: unexpectedTestCall,
        },
        customAttributeDefinitions: {
          list: unexpectedTestCall,
          lockForValues: unexpectedTestCall,
          lock: unexpectedTestCall,
          insert: unexpectedTestCall,
          update: unexpectedTestCall,
        },
      }),
      setPosition: unexpectedTestCall,
      updatePosition: unexpectedTestCall,
      updatePositionStatus: unexpectedTestCall,
      deletePosition: unexpectedTestCall,
    },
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
  mountAdminRpc(app, { position: adapter.positionAdminRouter });
  const response = await requestAdminQuery(app, "admin.position.search", query);
  expect(response.status).toBe(200);
  expect(await readAdminResult(response)).toEqual(JSON.parse(JSON.stringify(expected)));

  const hono = new Context(new Request("http://localhost"));
  hono.set("adminAuthorizationPolicy", testAdminAuthorizationPolicy);
  hono.set("userId", 1);
  hono.set("username", "admin");
  hono.set("userDetailDto", { roles: ["iam:admin"] });
  expect(await adapter.positionAdminRouter.createCaller({ hono }).search(query)).toEqual(expected);
});
