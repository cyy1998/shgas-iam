import { AsyncResource } from "node:async_hooks";
import { apiClient } from "@admin/lib/api-client";
import { expect, it } from "vitest";
import { mockAdminRpc } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();
const readCapabilities = AsyncResource.bind(() => apiClient.admin.authorization.capabilitySummary.query({}));

it("uses the current test's RPC handler when a worker-owned callback starts a batch", async () => {
  const rpc = mockAdminRpc();
  server.use(rpc.handler);
  await readCapabilities();
  expect(rpc.requests.map(({ procedure }) => procedure)).toEqual(["admin.authorization.capabilitySummary"]);
});
