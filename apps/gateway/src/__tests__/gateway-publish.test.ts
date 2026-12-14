import { expect, spyOn, test } from "bun:test";
import { ClientStatus } from "@iam/contracts-core";
import { ApisixAdminClient, type FetchLike } from "../adapters/apisix/apisix-admin-client";
import { createGatewayService } from "../application/gateway.service";
import { createEmptyResourceMap, getDefinition, getResourceId } from "../domain/resources";
import type { ManifestObject, ResourceKind } from "../domain/types";
import { createGatewayApp } from "../http/app";

const yaml =
  "service: {}\nupstreams:\n  - key: api\n    nodes: { 'api:30000': 1 }\nroutes:\n  - key: api\n    uri: /api/*\n    upstream: api\n";
const labels = { managed_by: "shgas-iam", source: "repo-manifest", env: "test", app: "tender" };
type Write = { method: string; kind: ResourceKind; id: string; value?: ManifestObject };

function fixture(options: { requestTimeoutMs?: number; operationTimeoutMs?: number } = {}) {
  const state = createEmptyResourceMap();
  const writes: Write[] = [];
  const methods: string[] = [];
  let effect: ((write: Write, forward: () => Response) => Promise<Response>) | undefined;
  let credential = { clientSecret: "client-secret", status: ClientStatus.Enable, isDelete: false };
  let childCredentials: unknown = { total: 0, list: {} };
  const fetch: FetchLike = async (input, init) => {
    methods.push(init?.method ?? "GET");
    const url = new URL(String(input));
    if (init?.method === "GET" && url.pathname.endsWith("/credentials")) {
      if (childCredentials instanceof Error) throw childCredentials;
      if (childCredentials instanceof Response) return childCredentials;
      return Response.json(childCredentials);
    }
    const [kind, id] = url.pathname.replace("/apisix/admin/", "").split("/") as [ResourceKind, string | undefined];
    const values = state[kind];
    if (init?.method === "GET")
      return Response.json({
        total: values.length,
        list: values.map((value) => ({ key: `/apisix/${kind}/${getResourceId(getDefinition(kind), value)}`, value })),
      });
    if (!id) throw new Error("Write requires an identity");
    const write = {
      method: init?.method ?? "GET",
      kind,
      id,
      value: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    writes.push(write);
    const forward = () => {
      const index = values.findIndex((value) => getResourceId(getDefinition(kind), value) === id);
      if (index >= 0) values.splice(index, 1);
      if (write.method === "PUT") values.push(structuredClone(write.value!));
      return Response.json(
        write.method === "PUT"
          ? { key: `/apisix/${kind}/${id}`, value: structuredClone(write.value) }
          : { key: `/apisix/${kind}/${id}`, deleted: "1" },
      );
    };
    return effect ? effect(write, forward) : forward();
  };
  const client = new ApisixAdminClient({
    adminUrl: "http://apisix.invalid/apisix/admin",
    adminKey: "admin-secret",
    fetch,
    ...options,
  });
  let tokenNumber = 0;
  const service = createGatewayService({
    generateRecoveryToken: () => `token-${++tokenNumber}`,
    gatewayEnv: "test",
    credentials: { readByClientCode: async () => credential },
    remote: client,
    writer: client,
    operationTimeoutMs: options.operationTimeoutMs,
  });
  const app = createGatewayApp({ service });
  return {
    state,
    writes,
    methods,
    client,
    app,
    intercept(callback: NonNullable<typeof effect>) {
      effect = callback;
    },
    setCredential(value: typeof credential) {
      credential = value;
    },
    setChildCredentials(value: unknown) {
      childCredentials = value;
    },
    request(extra = {}, endpoint = "/apply") {
      return app.request(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", apikey: "client-secret" },
        body: JSON.stringify({ scope: "test:tender", yaml, ...extra }),
      });
    },
  };
}

test("a JSON request can split a UTF-8 character across chunks", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ scope: "test:tender", yaml: "service: { desc: 网关 }" }));
  const split = bytes.findIndex((byte) => byte > 127) + 1;
  const { app, state } = fixture();
  const response = await app.request("/apply", {
    method: "POST",
    headers: { "content-type": "application/json", apikey: "client-secret" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.close();
      },
    }),
  });
  expect(response.status).toBe(200);
  expect(state.services[0]?.desc).toBe("网关");
});

test("formal HTTP apply publishes once, replans and reports no change without pruning candidates", async () => {
  const f = fixture();
  f.state.routes.push({ id: "tender.old.test", uri: "/old", labels });
  const published = await f.request();
  const body = await published.json();
  expect(published.status).toBe(200);
  expect(body.data).toMatchObject({ outcome: "applied", written: true, dryRun: false, prune: false });
  expect(f.writes.map((write) => [write.method, write.kind, write.id])).toEqual([
    ["PUT", "upstreams", "tender.api.test"],
    ["PUT", "services", "tender.test"],
    ["PUT", "routes", "tender.api.test"],
  ]);
  const next = await f.request();
  const nextBody = await next.json();
  expect(next.status).toBe(200);
  expect(nextBody.data).toMatchObject({ outcome: "no_change", written: false });
  expect(f.writes).toHaveLength(3);
  expect(f.state.routes.some((route) => route.id === "tender.old.test")).toBe(true);
});

test.each([
  { reason: "dynamic", remoteLabels: { ...labels, source: "dynamic-registry" } },
  { reason: "out_of_scope", remoteLabels: { ...labels, app: "another-app" } },
  { reason: "unmanaged", remoteLabels: {} },
])("a $reason ownership conflict rejects the whole apply before any write", async ({ reason, remoteLabels }) => {
  const f = fixture();
  f.state.routes.push({ id: "tender.api.test", uri: "/old", labels: remoteLabels });
  f.state.routes.push({ id: "tender.stale.test", uri: "/stale", labels });
  const before = structuredClone(f.state);
  const upsert = spyOn(f.client, "upsert");
  const remove = spyOn(f.client, "delete");

  const response = await f.request({ prune: true });
  const body = await response.json();
  expect(response.status).toBe(409);
  expect(body.code).toBe("GATEWAY_OWNERSHIP_CONFLICT");
  expect(body.data).toEqual({
    writeAttempted: false,
    conflicts: [{ kind: "routes", id: "tender.api.test", reason }],
  });
  expect(upsert).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(f.state).toEqual(before);
});

test("traffic conflicts preview only identities and stop all writes before pruning", async () => {
  const f = fixture();
  f.state.routes.push(
    {
      id: "other.route.test",
      uri: "/api/private",
      host: "internal.example",
      labels: { ...labels, app: "other" },
      plugins: { secret: "private-secret" },
    },
    { id: "tender.stale.test", uri: "/stale", labels },
  );
  const trafficConflicts = [
    {
      kind: "routes",
      id: "tender.api.test",
      conflictingId: "other.route.test",
      owner: "out_of_scope",
      reason: "route_overlap",
    },
  ];
  const preview = await (await f.request({ dryRun: true })).json();
  expect(preview.data.plan.trafficConflicts).toEqual(trafficConflicts);
  const response = await f.request({ prune: true });
  const body = await response.json();
  expect(response.status).toBe(409);
  expect(body.code).toBe("GATEWAY_TRAFFIC_CONFLICT");
  expect(body.data).toEqual({ writeAttempted: false, trafficConflicts });
  expect(JSON.stringify([preview, body])).not.toMatch(/internal.example|private|admin-secret|client-secret/);
  expect(f.writes).toEqual([]);
  f.state.services.push({ id: "tender.test" });
  expect((await (await f.request()).json()).code).toBe("GATEWAY_OWNERSHIP_CONFLICT");
});

test("formal apply skips unrelated invalid records but refuses bad records within the scope", async () => {
  const f = fixture();
  f.state.consumers.push({ username: "other_user_test", id: "private-id" });
  const first = await f.request();
  expect(first.status).toBe(200);
  expect((await first.json()).data.plan.ignored).toEqual([
    { kind: "consumers", id: "other_user_test", reason: "unreadable" },
  ]);
  f.state.consumers.push({ username: "tender_user_test", id: "private-id" });
  f.writes.length = 0;
  const rejected = await f.request({ yaml: "service: {}", prune: true });
  expect(rejected.status).toBe(502);
  expect((await rejected.json()).code).toBe("GATEWAY_REMOTE_INVALID");
  expect(f.writes).toEqual([]);
});

test("a rejected create restores every attempted target, preserves non-targets and allows the next apply", async () => {
  const f = fixture();
  f.state.routes.push({ id: "manual", uri: "/untouched", plugins: { "key-auth": { key: "remote-secret" } } });
  const before = structuredClone(f.state);
  let rejected = false;
  f.intercept(async (write, forward) => {
    if (!rejected && write.method === "PUT" && write.kind === "routes") {
      rejected = true;
      return new Response("private-remote-error", { status: 400 });
    }
    return forward();
  });
  const response = await f.request();
  const body = await response.json();
  expect(response.status).toBe(502);
  expect(body).toMatchObject({ code: "GATEWAY_APPLY_ROLLED_BACK", data: { outcome: "rolled_back" } });
  expect(JSON.stringify(body)).not.toMatch(/private-remote-error|remote-secret|client-secret|admin-secret/);
  expect(f.state).toEqual(before);
  expect(f.writes.map((write) => [write.method, write.kind])).toEqual([
    ["PUT", "upstreams"],
    ["PUT", "services"],
    ["PUT", "routes"],
    ["DELETE", "routes"],
    ["DELETE", "services"],
    ["DELETE", "upstreams"],
  ]);
  const next = await f.request();
  expect(next.status).toBe(200);
});

test.each(["update", "delete"])("a rejected %s restores the previous configuration", async (mode) => {
  const f = fixture();
  f.state.services.push({ id: "tender.test", name: "old-service", labels });
  f.state.routes.push({ id: "tender.old.test", uri: "/old", labels, service_id: "tender.test" });
  const before = structuredClone(f.state);
  let rejected = false;
  f.intercept(async (write, forward) => {
    if (
      !rejected &&
      (mode === "update"
        ? write.kind === "services" && write.method === "PUT"
        : write.kind === "routes" && write.method === "DELETE")
    ) {
      rejected = true;
      return new Response("rejected", { status: 400 });
    }
    return forward();
  });
  const response = await f.request({ prune: true });
  const body = await response.json();
  expect(response.status).toBe(502);
  expect(body.data.outcome).toBe("rolled_back");
  expect(f.state).toEqual(before);
});

test.each(["network", "body", "json", "server-error"])(
  "an applied write with %s failure is compensated but remains unknown and blocks this scope",
  async (mode) => {
    const f = fixture();
    let lost = false;
    f.intercept(async (write, forward) => {
      if (!lost && write.kind === "upstreams" && write.method === "PUT") {
        lost = true;
        forward();
        if (mode === "network") throw new Error("private-network-secret");
        if (mode === "body")
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("private-body-secret"));
              },
            }),
          );
        return new Response("private-json-secret", { status: mode === "server-error" ? 500 : 200 });
      }
      return forward();
    });
    const response = await f.request();
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(body).toMatchObject({ code: "GATEWAY_APPLY_UNKNOWN", data: { outcome: "unknown" } });
    expect(f.state.upstreams).toEqual([]);
    expect(f.writes.map((write) => write.method)).toEqual(["PUT", "DELETE"]);
    expect(JSON.stringify(body)).not.toMatch(/secret/);
    const remoteRequests = f.methods.length;
    const blocked = await f.request();
    expect(blocked.status).toBe(503);
    expect((await blocked.json()).code).toBe("GATEWAY_BLOCKED");
    expect(f.writes).toHaveLength(2);
    expect(f.methods).toHaveLength(remoteRequests);
  },
);

test.each(["rejected", "network"])("a %s compensation continues other inverses once and blocks", async (mode) => {
  const f = fixture();
  f.intercept(async (write, forward) => {
    if (write.kind === "routes" && write.method === "PUT") return new Response("denied", { status: 400 });
    if (write.kind === "routes" && write.method === "DELETE") {
      if (mode === "network") throw new Error("connection lost");
      return new Response("denied", { status: 403 });
    }
    return forward();
  });
  const response = await f.request();
  const body = await response.json();
  expect(body.code).toBe(mode === "network" ? "GATEWAY_APPLY_UNKNOWN" : "GATEWAY_ROLLBACK_FAILED");
  expect(f.writes.map((write) => [write.method, write.kind])).toEqual([
    ["PUT", "upstreams"],
    ["PUT", "services"],
    ["PUT", "routes"],
    ["DELETE", "routes"],
    ["DELETE", "services"],
    ["DELETE", "upstreams"],
  ]);
  const blocked = await f.request();
  expect((await blocked.json()).code).toBe("GATEWAY_BLOCKED");
});

async function blockTender(f: ReturnType<typeof fixture>) {
  f.intercept(async (write, forward) => (write.method === "PUT" ? new Response(null, { status: 500 }) : forward()));
  const failed = await f.request();
  expect(failed.status).toBe(503);
  expect(await failed.json()).toMatchObject({ code: "GATEWAY_APPLY_UNKNOWN", data: { recoveryToken: "token-1" } });
  f.intercept(async (_, forward) => forward());
}

test("only authenticated previews of the blocked scope reveal its recovery token", async () => {
  const f = fixture();
  await blockTender(f);
  const count = f.methods.length;
  for (const recoveryToken of [undefined, "token-2", "wrong"]) {
    const rejected = await f.request({ recoveryToken });
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toEqual({
      code: "GATEWAY_BLOCKED",
      message: "Publishing for this scope is blocked until inspected and recovered",
      data: { scope: "test:tender", reason: "apply_unknown" },
    });
  }
  const invalidDryRun = await f.request({ recoveryToken: "token-1", dryRun: true });
  expect(invalidDryRun.status).toBe(400);
  expect((await invalidDryRun.json()).code).toBe("GATEWAY_INPUT_INVALID");
  expect(f.methods).toHaveLength(count);
  const other = { scope: "test:other", yaml: "service: {}" };
  const preview = await (await f.request(other, "/diff")).json();
  expect(preview.data).not.toHaveProperty("blocked");
  expect(preview.data).not.toHaveProperty("recoveryToken");
  const published = await f.request(other);
  expect(published.status).toBe(200);
  expect((await published.json()).data).not.toHaveProperty("recovered");
  expect(f.state.services).toMatchObject([{ id: "other.test" }]);
  for (const response of [await f.request({}, "/diff"), await f.request({ dryRun: true, prune: true })]) {
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({
      outcome: "preview",
      blocked: true,
      blockReason: "apply_unknown",
      recoveryToken: "token-1",
    });
  }
  f.setCredential({ clientSecret: "changed", status: ClientStatus.Enable, isDelete: false });
  const denied = await f.request({}, "/diff");
  expect(denied.status).toBe(401);
  expect(await denied.text()).not.toContain("token-1");
});

test.each(["token", "", "x".repeat(257), null, 1])(
  "an unblocked scope rejects recoveryToken %j without reading APISIX",
  async (recoveryToken) => {
    const f = fixture();
    const response = await f.request({ recoveryToken });
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("GATEWAY_INPUT_INVALID");
    expect(f.methods).toEqual([]);
  },
);

test("a failed preflight or confirmed rollback preserves the original block and token", async () => {
  const f = fixture();
  await blockTender(f);
  const recover = async () => (await f.request({ recoveryToken: "token-1", prune: true })).json();
  const expectBlocked = async () => {
    const preview = await (await f.request({}, "/diff")).json();
    expect(preview.data).toMatchObject({ blocked: true, blockReason: "apply_unknown", recoveryToken: "token-1" });
  };
  f.state.routes.push({ id: "manual", uri: "/api/*" });
  expect((await recover()).code).toBe("GATEWAY_TRAFFIC_CONFLICT");
  await expectBlocked();
  f.state.routes.length = 0;
  f.state.ssls.push({ id: "tender.tls.test", labels, cert: "incomplete" });
  expect((await recover()).code).toBe("GATEWAY_SNAPSHOT_INVALID");
  await expectBlocked();
  f.state.ssls.length = 0;
  f.state.consumers.push({ username: "tender_user_test", id: "other" });
  expect((await recover()).code).toBe("GATEWAY_REMOTE_INVALID");
  f.state.consumers.length = 0;
  await expectBlocked();
  f.intercept(async (write, forward) => (write.method === "PUT" ? new Response(null, { status: 400 }) : forward()));
  const failure = await recover();
  expect(failure.code).toBe("GATEWAY_APPLY_ROLLED_BACK");
  expect(failure.data).not.toHaveProperty("recoveryToken");
  await expectBlocked();
});

test.each([
  ["apply_unknown", "GATEWAY_APPLY_UNKNOWN", 500],
  ["rollback_failed", "GATEWAY_ROLLBACK_FAILED", 400],
] as const)("a new %s rotates the blocked scope's token", async (reason, code, status) => {
  const f = fixture();
  await blockTender(f);
  f.intercept(async () => new Response(null, { status }));
  const failed = await f.request({ recoveryToken: "token-1" });
  expect(failed.status).toBe(503);
  expect(await failed.json()).toMatchObject({ code, data: { recoveryToken: "token-2" } });
  const before = f.methods.length;
  const stale = await f.request({ recoveryToken: "token-1" });
  expect(stale.status).toBe(503);
  expect((await stale.json()).data).toEqual({ scope: "test:tender", reason });
  expect(f.methods).toHaveLength(before);
  expect((await (await f.request({}, "/diff")).json()).data).toMatchObject({
    blocked: true,
    blockReason: reason,
    recoveryToken: "token-2",
  });
  f.intercept(async (_, forward) => forward());
  expect((await (await f.request({ recoveryToken: "token-2" })).json()).data.recovered).toBe(true);
});

test.each(["applied", "no_change"])(
  "successful recovery with %s clears the block and consumes the token",
  async (outcome) => {
    const f = fixture();
    const target = { yaml: "service: {}" };
    if (outcome === "no_change") expect((await f.request(target)).status).toBe(200);
    await blockTender(f);
    const recovery = { ...target, recoveryToken: "token-1" };
    const response = await f.request(recovery);
    expect(response.status).toBe(200);
    const result = (await response.json()).data;
    expect(result).toMatchObject({ outcome, recovered: true });
    expect(result).not.toHaveProperty("recoveryToken");
    const preview = (await (await f.request(target, "/diff")).json()).data;
    for (const field of ["blocked", "blockReason", "recoveryToken"]) expect(preview).not.toHaveProperty(field);
    const replay = await f.request(recovery);
    expect(replay.status).toBe(400);
    expect((await replay.json()).code).toBe("GATEWAY_INPUT_INVALID");
    const normal = await f.request(target);
    expect(normal.status).toBe(200);
    expect((await normal.json()).data).not.toHaveProperty("recovered");
  },
);

test("an incomplete TLS pre-state rejects the entire write set without blocking", async () => {
  const f = fixture();
  f.state.ssls.push({ id: "tender.tls.test", cert: "certificate", labels });
  const response = await f.request({ prune: true });
  expect(response.status).toBe(502);
  expect((await response.json()).code).toBe("GATEWAY_SNAPSHOT_INVALID");
  expect(f.writes).toEqual([]);
  f.state.ssls.length = 0;
  const next = await f.request();
  expect(next.status).toBe(200);
});

test("an upstream pre-state without a routing target rejects before any write and does not block the next apply", async () => {
  const f = fixture();
  f.state.upstreams.push({ id: "tender.api.test", labels });
  const before = structuredClone(f.state);
  f.intercept(async (write, forward) => {
    if (write.method === "PUT" && (write.kind === "routes" || (write.kind === "upstreams" && !write.value?.nodes)))
      return new Response("invalid resource", { status: 400 });
    return forward();
  });
  const response = await f.request();
  const body = await response.json();
  expect(response.status).toBe(502);
  expect(body.code).toBe("GATEWAY_SNAPSHOT_INVALID");
  expect(f.writes).toEqual([]);
  expect(f.state).toEqual(before);
  f.state.upstreams[0]!.nodes = { "old:30000": 1 };
  f.intercept(async (_write, forward) => forward());
  const next = await f.request();
  expect(next.status).toBe(200);
  expect((await next.json()).data.outcome).toBe("applied");
});

test.each([
  { total: 1, list: [{}] },
  { total: 0 },
  { total: 0, list: { unknown: true } },
  new Error("private-reader-failure"),
  Response.json({ message: "Unknown endpoint" }, { status: 404 }),
])("consumer child credentials must be confirmed absent before any prune write: %j", async (credentials) => {
  const f = fixture();
  f.state.consumers.push({ username: "tender_old_test", labels, plugins: {} });
  f.setChildCredentials(credentials);
  const response = await f.request({ prune: true });
  expect(response.status).toBe(502);
  expect((await response.json()).code).toBe("GATEWAY_SNAPSHOT_INVALID");
  expect(f.writes).toEqual([]);
  f.setChildCredentials({ total: 0, list: {} });
  const next = await f.request({ prune: true });
  expect(next.status).toBe(200);
});

test("only the APISIX Key not found credential response confirms an absent child collection", async () => {
  const f = fixture();
  f.state.consumers.push({ username: "tender_old_test", labels, plugins: {} });
  f.setChildCredentials(Response.json({ message: "Key not found" }, { status: 404 }));
  const response = await f.request({ prune: true });
  expect(response.status).toBe(200);
  expect(f.state.consumers).toEqual([]);
});

test("a late original write cannot turn a matching compensation into a rolled-back result", async () => {
  const f = fixture({ requestTimeoutMs: 10, operationTimeoutMs: 1000 });
  let settle!: () => void;
  let originalFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    originalFinished = resolve;
  });
  f.intercept((write, forward) => {
    if (write.method === "PUT")
      return new Promise<Response>((resolve) => {
        settle = () => {
          resolve(forward());
          originalFinished();
        };
      });
    return Promise.resolve(forward());
  });
  const response = await f.request();
  expect((await response.json()).data.outcome).toBe("unknown");
  expect(f.state.upstreams).toEqual([]);
  settle();
  await finished;
  expect(f.state.upstreams).toHaveLength(1);
  const blocked = await f.request();
  expect((await blocked.json()).code).toBe("GATEWAY_BLOCKED");
  expect(f.writes.map((write) => write.method)).toEqual(["PUT", "DELETE"]);
});

test("exhausting the total execution budget reports unknown and blocks rather than extending recovery", async () => {
  const f = fixture({ requestTimeoutMs: 1000, operationTimeoutMs: 15 });
  f.intercept(async () => new Promise<Response>(() => {}));
  const response = await f.request();
  expect((await response.json()).code).toBe("GATEWAY_APPLY_UNKNOWN");
  expect(f.writes.map((write) => write.method)).toEqual(["PUT"]);
  const blocked = await f.request();
  expect((await blocked.json()).code).toBe("GATEWAY_BLOCKED");
});

test("SSL source uses a local key and maps only the external private_key to the APISIX TLS key", async () => {
  const f = fixture();
  const response = await f.request({
    yaml: "service: {}\nssls:\n  - key: tls\n    cert: ${TLS_CERT}\n    private_key: ${TLS_PRIVATE_KEY}\n    snis: [gateway.invalid]\n",
    variables: { TLS_CERT: "synthetic-certificate", TLS_PRIVATE_KEY: "synthetic-private-key" },
  });
  expect(response.status).toBe(200);
  expect(f.state.ssls).toEqual([
    {
      id: "tender.tls.test",
      cert: "synthetic-certificate",
      key: "synthetic-private-key",
      snis: ["gateway.invalid"],
      labels,
    },
  ]);
  expect(JSON.stringify(await response.json())).not.toMatch(/synthetic|private_key/);
});

test("an SSL source without private_key is rejected before contacting APISIX", async () => {
  const f = fixture();
  const response = await f.request({
    yaml: "service: {}\nssls:\n  - key: tls\n    cert: ${TLS_CERT}\n    snis: [gateway.invalid]\n",
    variables: { TLS_CERT: "certificate" },
  });
  expect(response.status).toBe(400);
  expect(f.methods).toEqual([]);
});

test("Consumer usernames use APISIX-compatible separators while other resource identities stay stable", async () => {
  const f = fixture();
  const response = await f.request({
    yaml: `${yaml}consumers:\n  - key: api\n    plugins:\n      key-auth:\n        key: \u0024{CONSUMER_KEY}\n`,
    variables: { CONSUMER_KEY: "consumer-secret" },
  });
  expect(response.status).toBe(200);
  expect(f.state.consumers).toEqual([
    { username: "tender_api_test", plugins: { "key-auth": { key: "consumer-secret" } }, labels },
  ]);
  expect(f.state.upstreams[0]?.id).toBe("tender.api.test");
  expect(f.state.services[0]?.id).toBe("tender.test");
  expect(f.state.routes[0]?.id).toBe("tender.api.test");
});

test.each(["publishing", "compensating"])(
  "busy covers the %s phase and does not queue or write a second apply",
  async (phase) => {
    const f = fixture();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let waited = false;
    f.intercept(async (write, forward) => {
      if (phase === "compensating" && write.method === "PUT" && write.kind === "routes")
        return new Response("denied", { status: 400 });
      if (!waited && (phase === "publishing" ? write.method === "PUT" : write.method === "DELETE")) {
        waited = true;
        entered();
        await gate;
      }
      return forward();
    });
    const pending = f.request();
    await started;
    try {
      const count = f.methods.length;
      for (const options of [{}, { scope: "test:other" }, { scope: "test:other", dryRun: true }]) {
        const busy = await f.request(options);
        expect(busy.status).toBe(409);
        expect((await busy.json()).code).toBe("GATEWAY_BUSY");
      }
      expect(f.methods).toHaveLength(count);
      expect((await f.request({}, "/diff")).status).toBe(200);
      if (phase === "publishing") {
        const independent = await fixture().request();
        expect(independent.status).toBe(200);
      }
    } finally {
      release();
    }
    const completed = await pending;
    expect(completed.status).toBe(phase === "publishing" ? 200 : 502);
  },
);

test("an authenticated operation finishes after credential disablement while the next request reauthenticates", async () => {
  const f = fixture();
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let waited = false;
  f.intercept(async (_write, forward) => {
    if (!waited) {
      waited = true;
      entered();
      await gate;
    }
    return forward();
  });
  const pending = f.request();
  await started;
  f.setCredential({ clientSecret: "rotated-secret", status: ClientStatus.Disable, isDelete: false });
  release();
  const completed = await pending;
  expect(completed.status).toBe(200);
  const count = f.methods.length;
  const rejected = await f.request();
  expect(rejected.status).toBe(401);
  expect(f.methods).toHaveLength(count);
});

test("the total deadline also bounds compensation and leaves the scope blocked", async () => {
  const f = fixture({ requestTimeoutMs: 1000, operationTimeoutMs: 20 });
  f.intercept(async (write, forward) => {
    if (write.method === "PUT" && write.kind === "routes") return new Response("denied", { status: 400 });
    if (write.method === "DELETE") return new Promise<Response>(() => {});
    return forward();
  });
  const response = await f.request();
  expect((await response.json()).code).toBe("GATEWAY_APPLY_UNKNOWN");
  expect(f.writes.map((write) => write.method)).toEqual(["PUT", "PUT", "PUT", "DELETE"]);
  const blocked = await f.request();
  expect((await blocked.json()).code).toBe("GATEWAY_BLOCKED");
});

test("an unrecognized DELETE 404 cannot certify compensation even when a read would appear restored", async () => {
  const f = fixture();
  f.intercept(async (write, forward) => {
    if (write.kind === "routes" && write.method === "PUT") return new Response("denied", { status: 400 });
    if (write.kind === "routes" && write.method === "DELETE")
      return Response.json({ message: "Unknown endpoint" }, { status: 404 });
    return forward();
  });
  const response = await f.request();
  expect((await response.json()).code).toBe("GATEWAY_ROLLBACK_FAILED");
  const blocked = await f.request();
  expect((await blocked.json()).code).toBe("GATEWAY_BLOCKED");
});

test.each(["empty", "null", "object", "wrong-key", "wrong-identity", "missing-value", "accepted"])(
  "a %s 2xx PUT acknowledgement cannot certify publication",
  async (mode) => {
    const f = fixture();
    let supplied = false;
    f.intercept(async (write, forward) => {
      const response = forward();
      if (!supplied && write.method === "PUT") {
        supplied = true;
        if (mode === "empty") return new Response("");
        if (mode === "null") return Response.json(null);
        if (mode === "object") return Response.json({});
        return Response.json(
          {
            key: `/apisix/upstreams/${mode === "wrong-key" ? "another" : write.id}`,
            ...(mode === "missing-value" ? {} : { value: { id: mode === "wrong-identity" ? "another" : write.id } }),
          },
          { status: mode === "accepted" ? 202 : 200 },
        );
      }
      return response;
    });
    const response = await f.request();
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe("GATEWAY_APPLY_UNKNOWN");
    expect(f.state.upstreams).toEqual([]);
    const blocked = await f.request();
    expect((await blocked.json()).code).toBe("GATEWAY_BLOCKED");
  },
);

test.each(["incomplete", "wrong-key", "zero-deleted"])(
  "a %s 2xx DELETE acknowledgement cannot certify a rollback",
  async (mode) => {
    const f = fixture();
    f.intercept(async (write, forward) => {
      if (write.method === "PUT" && write.kind === "routes") return new Response("denied", { status: 400 });
      const response = forward();
      return write.method === "DELETE"
        ? Response.json(
            mode === "incomplete"
              ? {}
              : {
                  key: `/apisix/${write.kind}/${mode === "wrong-key" ? "another" : write.id}`,
                  deleted: mode === "zero-deleted" ? "0" : "1",
                },
          )
        : response;
    });
    const response = await f.request();
    expect((await response.json()).code).toBe("GATEWAY_APPLY_UNKNOWN");
    const blocked = await f.request();
    expect((await blocked.json()).code).toBe("GATEWAY_BLOCKED");
  },
);

test.each(["root", "node"])("a complete %s acknowledgement permits additional server metadata", async (shape) => {
  const f = fixture();
  f.intercept(async (_write, forward) => {
    const ack = await forward().json();
    return Response.json(
      shape === "node" ? { node: ack, serverExtension: { version: 1 } } : { ...ack, serverExtension: { version: 1 } },
    );
  });
  const response = await f.request();
  expect(response.status).toBe(200);
  expect((await response.json()).data.outcome).toBe("applied");
});
