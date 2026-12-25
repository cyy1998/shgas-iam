import { expect, mock, test } from "bun:test";
import type { AdminBindings } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { mountAdminRpc, readAdminResult, requestAdminMutation } from "@backend/surfaces/admin/testing/admin-rpc";
import { unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { PositionStatus } from "@iam/contracts-core";
import { Hono } from "hono";
import { addTestAdminAuthorizationMiddleware } from "../../../../testing/admin-authorization";
import { createPositionAdapter } from "../position.adapter";

test("Position status preserves the no-op result", async () => {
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
      previewDelete: unexpectedTestCall,
      confirmDelete: unexpectedTestCall,
    },
  });
  const app = new Hono<AdminBindings>();
  addTestAdminAuthorizationMiddleware(app);
  mountAdminRpc(app, { position: adapter.positionAdminRouter });

  const response = await requestAdminMutation(app, "admin.position.updateStatus", {
    posCode: "DEV",
    status: PositionStatus.Enable,
  });
  expect(response.status).toBe(200);
  expect(await readAdminResult(response)).toEqual(outcome);
  expect(updatePositionStatus).toHaveBeenCalledWith(
    "DEV",
    PositionStatus.Enable,
    expect.objectContaining({ actorUserId: 1 }),
  );
});
