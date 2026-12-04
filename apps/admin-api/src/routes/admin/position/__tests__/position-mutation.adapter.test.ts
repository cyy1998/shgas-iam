import { expect, mock, test } from "bun:test";
import { unexpectedTestCall } from "@admin-api/test/fakes";
import { PositionStatus } from "@iam/contracts-core";
import { Hono } from "hono";
import { addTestAdminAuthorizationMiddleware } from "../../../../testing/admin-authorization";
import { createPositionAdapter } from "../position.adapter";
import { createPositionRoute } from "../position.index";

test("REST Position status maps the URL and body and preserves the no-op result", async () => {
  const outcome = { changed: false, result: null };
  const updatePositionStatus = mock(async () => outcome);
  const adapter = createPositionAdapter({
    positionService: {
      searchPositionsFuzzy: unexpectedTestCall,
      getPositionDetailByCode: unexpectedTestCall,
      setPosition: unexpectedTestCall,
      updatePosition: unexpectedTestCall,
      updatePositionStatus,
      deletePosition: unexpectedTestCall,
    },
  });
  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app);
  app.route("/admin", createPositionRoute(adapter));

  const response = await app.request("/admin/positions/DEV/status", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: PositionStatus.Enable }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ code: 200, data: outcome, message: "success" });
  expect(updatePositionStatus).toHaveBeenCalledWith(
    "DEV",
    PositionStatus.Enable,
    expect.objectContaining({ actorUserId: 1 }),
  );
});
