import { expect, test } from "bun:test";
import { once } from "node:events";
import { connect } from "node:net";
import { ClientStatus } from "@iam/contracts-core";
import { bounded } from "../support/apisix.fixture";
import { seedGatewayClient, useGatewayTestDatabase } from "../support/database.fixture";
import { withGatewayLifecycleFixture } from "../support/gateway-lifecycle.fixture";
import { verifySevenKinds } from "../support/seven-kinds.fixture";

const getDatabase = useGatewayTestDatabase();

test("a real TCP disconnect leaves the original publish running once and busy until completion", async () => {
  await withGatewayLifecycleFixture(
    getDatabase(),
    async ({ proxy, remote, startGateway, connectCaller, body, observeAvailability }) => {
      const gateway = await startGateway();
      const gate = proxy.interceptOnce({ method: "PUT", path: "/apisix/admin/upstreams/tender.api.test" });
      const caller = await connectCaller(gateway, body("first"));
      await gate.entered;
      await caller.disconnect();
      expect(caller.receivedBytes()).toBe(0);
      const accessBeforeBusy = proxy.journal.length;
      const busy = await gateway.apply(body("second"));
      expect(busy).toMatchObject({ status: 409, body: { code: "GATEWAY_BUSY" } });
      const busyPreview = await gateway.apply({ ...body("observation"), dryRun: true });
      expect(busyPreview).toMatchObject({ status: 409, body: { code: "GATEWAY_BUSY" } });
      expect(proxy.journal.length).toBe(accessBeforeBusy);
      expect((await gateway.diff(body("observation"))).status).toBe(200);
      gate.release();
      await gate.completed;
      const available = await observeAvailability(gateway);
      expect(available.status).toBe(200);
      const { resources: actual } = await remote.read();
      expect(actual.routes).toHaveLength(1);
      expect(actual.routes[0]).toMatchObject({ id: "tender.api.test", uri: "/first/*" });
      expect(proxy.journal.filter((entry) => entry.method === "PUT").map((entry) => entry.path)).toEqual([
        "/apisix/admin/upstreams/tender.api.test",
        "/apisix/admin/services/tender.test",
        "/apisix/admin/routes/tender.api.test",
      ]);
    },
  );
}, 180_000);

test("the service deadline blocks a disconnected publish even when its original remote write arrives late", async () => {
  await withGatewayLifecycleFixture(
    getDatabase(),
    async ({ proxy, remote, startGateway, connectCaller, body, observeAvailability }) => {
      const gateway = await startGateway({ operationTimeoutMs: 1500, requestTimeoutMs: 1500 });
      const lateWrite = proxy.interceptOnce({ method: "PUT", path: "/apisix/admin/upstreams/tender.api.test" });
      const caller = await connectCaller(gateway, body("late"));
      await lateWrite.entered;
      await caller.disconnect();
      const blocked = await observeAvailability(gateway);
      expect(blocked).toMatchObject({
        status: 200,
        body: {
          data: {
            dryRun: true,
            blocked: true,
            blockReason: "apply_unknown",
            recoveryToken: expect.any(String),
          },
        },
      });
      const { resources: beforeLateWrite } = await remote.read();
      expect(beforeLateWrite.upstreams).toHaveLength(0);
      lateWrite.release();
      await lateWrite.completed;
      const { resources: afterLateWrite } = await remote.read();
      expect(afterLateWrite.upstreams[0]).toMatchObject({ id: "tender.api.test", desc: "late" });
      const stillBlocked = await gateway.apply(body("must-not-retry"));
      expect(stillBlocked.body.code).toBe("GATEWAY_BLOCKED");
      expect(proxy.journal.filter((entry) => entry.method === "PUT")).toHaveLength(1);
      expect(proxy.journal.filter((entry) => entry.method === "DELETE")).toHaveLength(0);
      await remote.delete("upstreams", "tender.api.test");
    },
  );
}, 180_000);

test("the Gateway publishes seven resource kinds and drains an in-flight apply before shutdown", async () => {
  await withGatewayLifecycleFixture(getDatabase(), async ({ proxy, remote, database, startGateway, body }) => {
    await seedGatewayClient(database, {
      clientCode: "iam",
      clientName: "IAM",
      clientSecret: "lifecycle-client-key",
      status: ClientStatus.Enable,
    });
    const gateway = await startGateway();
    await verifySevenKinds(gateway, remote, proxy);
    const journalStart = proxy.journal.length;
    const gate = proxy.interceptOnce({ method: "PUT", path: "/apisix/admin/upstreams/tender.api.test" });
    const publication = gateway.apply(body("drained"));
    await gate.entered;
    gateway.shutdown();
    await gateway.waitForEvent("gateway_stopping");
    let newApply: Awaited<ReturnType<typeof gateway.apply>> | undefined;
    let connectionFailure: unknown;
    try {
      newApply = await gateway.apply(body("must-not-run"));
    } catch (error) {
      connectionFailure = error;
    }
    const refusedConnection =
      connectionFailure instanceof Error &&
      "code" in connectionFailure &&
      ["ConnectionRefused", "SocketClosed", "ECONNREFUSED", "ECONNRESET", "EPIPE"].includes(
        String(connectionFailure.code),
      );
    expect(refusedConnection || (newApply?.status === 503 && newApply.body.code === "GATEWAY_STOPPING")).toBe(true);
    expect(gateway.child.exitCode).toBeNull();
    expect(gateway.child.signalCode).toBeNull();
    expect(proxy.journal.slice(journalStart).filter((entry) => entry.method === "PUT")).toHaveLength(1);
    gate.release();
    const result = await publication;
    expect(result).toMatchObject({ status: 200, body: { data: { outcome: "applied", written: true } } });
    const exited = await gateway.waitForExit();
    expect(exited).toEqual({ code: 0, signal: null });
    await gateway.waitForEvent("gateway_stopped");
    const { resources: actual } = await remote.read();
    expect(actual.routes[0]).toMatchObject({ uri: "/drained/*" });
    const sessions = await database.sql<
      { count: number }[]
    >`SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = 'iam-gateway' AND datname = current_database()`;
    expect(sessions[0]?.count).toBe(0);
    let listening = false;
    try {
      await fetch(`${gateway.origin}/health`, { signal: AbortSignal.timeout(1000) });
      listening = true;
    } catch {}
    expect(listening).toBe(false);
  });
}, 180_000);

test("shutdown exits 1 when an incomplete HTTP request exceeds the drain deadline", async () => {
  await withGatewayLifecycleFixture(getDatabase(), async ({ proxy, startGateway }) => {
    const gateway = await startGateway({
      operationTimeoutMs: 100,
      requestTimeoutMs: 100,
      shutdownTimeoutMs: 150,
    });
    const socket = connect(gateway.port, "127.0.0.1");
    try {
      await once(socket, "connect", { signal: AbortSignal.timeout(2_000) });
      await bounded(
        new Promise<void>((resolve, reject) => {
          socket.write(
            'POST /apply HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\napikey: lifecycle-client-key\r\nContent-Length: 200\r\n\r\n{"scope":',
            (error) => (error ? reject(error) : resolve()),
          );
        }),
        "partial HTTP request",
        2_000,
      );
      const health = await fetch(`${gateway.origin}/health`, { signal: AbortSignal.timeout(2_000) });
      await health.arrayBuffer();
      expect(health.status).toBe(200);
      gateway.shutdown();
      const exited = await gateway.waitForExit();
      expect(exited).toEqual({ code: 1, signal: null });
      await gateway.waitForEvent("gateway_shutdown_failed");
      expect(proxy.journal).toEqual([]);
    } finally {
      socket.destroy();
    }
  });
}, 10_000);

test("a fresh process starts without the old scope block after manual repair", async () => {
  await withGatewayLifecycleFixture(
    getDatabase(),
    async ({ proxy, remote, startGateway, connectCaller, body, observeAvailability }) => {
      const gateway = await startGateway();
      const lostResponse = proxy.interceptOnce({
        method: "PUT",
        path: "/apisix/admin/upstreams/tender.api.test",
        action: "drop_after_forward",
      });
      const failedRecovery = proxy.interceptOnce({
        method: "DELETE",
        path: "/apisix/admin/upstreams/tender.api.test",
        action: "reject",
      });
      const caller = await connectCaller(gateway, body("unknown"));
      await lostResponse.entered;
      await caller.disconnect();
      lostResponse.release();
      await failedRecovery.entered;
      const busy = await gateway.apply(body("must-not-run"));
      expect(busy.body.code).toBe("GATEWAY_BUSY");
      failedRecovery.release();
      await failedRecovery.completed;
      const blocked = await observeAvailability(gateway);
      expect(blocked).toMatchObject({
        status: 200,
        body: {
          data: {
            dryRun: true,
            blocked: true,
            blockReason: "apply_unknown",
            recoveryToken: expect.any(String),
          },
        },
      });
      const accessBeforeBlocked = proxy.journal.length;
      const rejected = await gateway.apply(body("still-blocked"));
      expect(rejected.body.code).toBe("GATEWAY_BLOCKED");
      expect(proxy.journal.length).toBe(accessBeforeBlocked);
      const preview = await gateway.diff(body("unknown"));
      expect(preview).toMatchObject({ status: 200, body: { data: { outcome: "preview" } } });
      const previewCalls = proxy.journal.slice(accessBeforeBlocked);
      expect(previewCalls).not.toHaveLength(0);
      expect(previewCalls.every(({ method }) => method === "GET")).toBe(true);
      const { resources: actual } = await remote.read();
      expect(actual.upstreams).toHaveLength(1);
      expect(actual.upstreams[0]).toMatchObject({ id: "tender.api.test", desc: "unknown" });
      expect(proxy.journal.filter((entry) => entry.method === "PUT")).toHaveLength(1);
      // An operator first joins the failed attempt, inspects APISIX and repairs its remaining object.
      await remote.delete("upstreams", "tender.api.test");
      const { resources: repaired } = await remote.read();
      expect(repaired.upstreams).toHaveLength(0);
      gateway.shutdown();
      const stopped = await gateway.waitForExit();
      expect(stopped).toEqual({ code: 0, signal: null });
      const writesBeforeRestart = proxy.journal.filter((entry) => entry.method !== "GET").length;
      const restarted = await startGateway();
      expect(proxy.journal.filter((entry) => entry.method !== "GET")).toHaveLength(writesBeforeRestart);
      const published = await restarted.apply(body("recovered"));
      expect(published).toMatchObject({ status: 200, body: { data: { outcome: "applied", written: true } } });
      const { resources: afterRestart } = await remote.read();
      expect(afterRestart.routes[0]).toMatchObject({ uri: "/recovered/*" });
    },
  );
}, 180_000);

test("another scope can publish while a blocked scope recovers in the same Gateway process", async () => {
  await withGatewayLifecycleFixture(getDatabase(), async ({ proxy, remote, database, startGateway, body }) => {
    await seedGatewayClient(database, {
      clientCode: "other",
      clientName: "Other",
      clientSecret: "lifecycle-client-key",
      status: ClientStatus.Enable,
    });
    const gateway = await startGateway();
    const lost = proxy.interceptOnce({
      method: "PUT",
      path: "/apisix/admin/upstreams/tender.api.test",
      action: "drop_after_forward",
    });
    const pending = gateway.apply(body("first"));
    await lost.entered;
    lost.release();
    const failure = await pending;
    expect(failure).toMatchObject({ status: 503, body: { code: "GATEWAY_APPLY_UNKNOWN" } });
    const token = failure.body.data.recoveryToken;
    expect(token).toBeString();
    const other = { ...body("other"), scope: "test:other" };
    const result = await gateway.apply(other);
    expect(result).toMatchObject({ status: 200, body: { data: { outcome: "applied" } } });
    expect(JSON.stringify(result.body)).not.toContain(token);
    const before = proxy.journal.length;
    for (const recoveryToken of [undefined, "invalid"]) {
      const rejected = await gateway.apply({ ...body("retry"), recoveryToken });
      expect(rejected.status).toBe(503);
      expect(rejected.body.code).toBe("GATEWAY_BLOCKED");
      expect(rejected.body.data).toEqual({ scope: "test:tender", reason: "apply_unknown" });
    }
    expect(proxy.journal).toHaveLength(before);
    const target = body("repaired");
    const preview = await gateway.diff(target);
    const dryRun = await gateway.apply({ ...target, dryRun: true });
    for (const response of [preview, dryRun]) {
      expect(response).toMatchObject({
        status: 200,
        body: { data: { blocked: true, blockReason: "apply_unknown", recoveryToken: token } },
      });
    }
    expect((await remote.read()).resources.upstreams.map(({ id }) => id)).toEqual(["other.api.test"]);
    const recovered = await gateway.apply({ ...target, recoveryToken: preview.body.data.recoveryToken });
    expect(recovered).toMatchObject({ status: 200, body: { data: { outcome: "applied", recovered: true } } });
    expect((await gateway.diff(target)).body.data).not.toHaveProperty("blocked");
    const replay = await gateway.apply({ ...target, recoveryToken: token });
    expect(replay).toMatchObject({ status: 400, body: { code: "GATEWAY_INPUT_INVALID" } });
    const routes = (await remote.read()).resources.routes;
    expect(routes.map(({ uri }) => uri).sort()).toEqual(["/other/*", "/repaired/*"]);
  });
}, 180_000);

test("a disconnected caller cannot release apply ownership while real compensation is running", async () => {
  await withGatewayLifecycleFixture(
    getDatabase(),
    async ({ proxy, remote, startGateway, connectCaller, body, observeAvailability }) => {
      await remote.upsert("upstreams", "unrelated", { type: "roundrobin", nodes: { "127.0.0.1:30001": 1 } });
      const gateway = await startGateway();
      const rejection = proxy.interceptOnce({
        method: "PUT",
        path: "/apisix/admin/routes/tender.api.test",
        action: "reject",
      });
      const recovery = proxy.interceptOnce({ method: "DELETE", path: "/apisix/admin/routes/tender.api.test" });
      const caller = await connectCaller(gateway, body("rejected"));
      await rejection.entered;
      await caller.disconnect();
      rejection.release();
      await recovery.entered;
      const busy = await gateway.apply(body("must-not-run"));
      expect(busy).toMatchObject({ status: 409, body: { code: "GATEWAY_BUSY" } });
      recovery.release();
      await recovery.completed;
      const available = await observeAvailability(gateway);
      expect(available.status).toBe(200);
      const { resources: actual } = await remote.read();
      expect(actual.routes).toHaveLength(0);
      expect(actual.services).toHaveLength(0);
      expect(actual.upstreams.map((resource) => resource.id)).toEqual(["unrelated"]);
      expect(proxy.journal.filter((entry) => entry.method === "DELETE").map((entry) => entry.path)).toEqual([
        "/apisix/admin/routes/tender.api.test",
        "/apisix/admin/services/tender.test",
        "/apisix/admin/upstreams/tender.api.test",
      ]);
    },
  );
}, 180_000);
