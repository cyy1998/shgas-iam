import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { ClientStatus } from "@iam/contracts-core";
import { stringify } from "yaml";
import { ApisixAdminClient } from "../../src/adapters/apisix/apisix-admin-client";
import { createClientCredentialReader } from "../../src/adapters/postgres/client-credential.repository";
import { createGatewayService } from "../../src/application/gateway.service";
import { normalizeForCompare } from "../../src/domain/normalize";
import { getResourceId, resourceDefinitions } from "../../src/domain/resources";
import type { ManifestObject, ResourceKind } from "../../src/domain/types";
import { createGatewayApp } from "../../src/http/app";
import { type ApisixFixture, withApisixFixture } from "../support/apisix.fixture";
import { seedGatewayClient, useGatewayTestDatabase } from "../support/database.fixture";
import { certificate, privateKey } from "../support/tls.fixture";

function source(version: string) {
  return {
    service: {
      desc: version,
      plugin_configs: [{ key: "shared", plugins: { "request-id": {}, "proxy-rewrite": { uri: `/${version}` } } }],
    },
    upstreams: [{ key: "api", type: "roundrobin", nodes: { "127.0.0.1:30000": 1 }, desc: version }],
    plugin_metadata: [
      { key: "opentelemetry", collector: { address: "127.0.0.1:4318" }, resource: { service: version } },
    ],
    consumers: [{ key: "reader", desc: version, plugins: { "key-auth": { key: "${CONSUMER_KEY}" } } }],
    ssls: [
      { key: "tls", cert: "${TLS_CERT}", private_key: "${TLS_PRIVATE_KEY}", snis: [`${version}.gateway.invalid`] },
    ],
    routes: [{ key: "api", uri: `/${version}/*`, upstream: "api", plugin_config: "shared" }],
  };
}

function comparable(state: Record<ResourceKind, ManifestObject[]>) {
  return Object.fromEntries(
    resourceDefinitions.map((definition) => [
      definition.kind,
      [...state[definition.kind]]
        .sort((left, right) =>
          (getResourceId(definition, left) ?? "").localeCompare(getResourceId(definition, right) ?? ""),
        )
        .map((value) => normalizeForCompare(definition.kind, value)),
    ]),
  );
}

const getDatabase = useGatewayTestDatabase();

async function createTenderPublisher(fixture: ApisixFixture) {
  const database = getDatabase();
  await seedGatewayClient(database, {
    clientCode: "tender",
    clientName: "Tender",
    clientSecret: "publication-test-api-key",
    status: ClientStatus.Enable,
  });
  const remote = new ApisixAdminClient(fixture);
  const app = createGatewayApp({
    service: createGatewayService({
      gatewayEnv: "test",
      credentials: createClientCredentialReader(database.sql),
      remote,
      writer: remote,
    }),
  });
  const apply = (manifest: ManifestObject, variables: Record<string, string> = {}) =>
    app.request("/apply", {
      method: "POST",
      headers: { "content-type": "application/json", apikey: "publication-test-api-key" },
      body: JSON.stringify({ scope: "test:tender", variables, yaml: stringify(manifest) }),
    });
  return { remote, apply };
}

test("traffic conflicts preserve the existing APISIX route and certificate", async () => {
  await withApisixFixture(async (fixture) => {
    const { remote, apply } = await createTenderPublisher(fixture);
    const labels = { managed_by: "shgas-iam", source: "repo-manifest", env: "test", app: "other" };
    await remote.upsert("routes", "other.orders.test", {
      uri: "/orders/*",
      host: "orders.example.test",
      labels,
      upstream: { type: "roundrobin", nodes: { "127.0.0.1:30000": 1 } },
    });
    await remote.upsert("ssls", "other.tls.test", {
      cert: certificate,
      key: privateKey,
      snis: ["orders.gateway.invalid"],
      labels,
    });
    const before = await remote.read();
    const response = await apply(
      {
        service: {},
        upstreams: [{ key: "api", nodes: { "127.0.0.1:30001": 1 } }],
        routes: [{ key: "read", uri: "/orders/1", host: "orders.example.test", upstream: "api" }],
        ssls: source("orders").ssls,
      },
      { TLS_CERT: certificate, TLS_PRIVATE_KEY: privateKey },
    );
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body.code).toBe("GATEWAY_TRAFFIC_CONFLICT");
    expect(body.data).toEqual({
      writeAttempted: false,
      trafficConflicts: [
        {
          kind: "routes",
          id: "tender.read.test",
          conflictingId: "other.orders.test",
          owner: "out_of_scope",
          reason: "route_overlap",
        },
        {
          kind: "ssls",
          id: "tender.tls.test",
          conflictingId: "other.tls.test",
          owner: "out_of_scope",
          reason: "sni_overlap",
        },
      ],
    });
    expect(JSON.stringify(body)).not.toMatch(/BEGIN|publication-test-api-key|orders\.(example|gateway)|127\.0\.0\.1/);
    expect(await remote.read()).toEqual(before);
  });
}, 180_000);

test("real APISIX validates Custom SSO plugin modes on terminal routes", async () => {
  await withApisixFixture(async (fixture) => {
    const { remote, apply } = await createTenderPublisher(fixture);
    const callback = {
      client_code: "tender",
      client_secret: "${TENDER_SSO_SECRET}",
      token_endpoint: "https://iam.example.test/sso/token",
      timeout_ms: 5000,
    };
    const login = {
      mode: "login",
      client_code: "tender",
      authorize_endpoint: "https://iam.example.test/sso/authorize",
      callback_endpoint: "https://tender.example.test/sso/callback",
      pkce_enabled: true,
      pkce_cookie_path: "/sso/callback",
    };
    const refresh = {
      mode: "refresh",
      client_code: "tender",
      client_secret: callback.client_secret,
      token_refresh_endpoint: "https://iam.example.test/sso/token/refresh",
      refresh_cookie_path: "/sso/refresh",
    };
    const pkceCallback = {
      ...callback,
      mode: "callback",
      pkce_enabled: true,
      pkce_cookie_path: login.pkce_cookie_path,
      refresh_token_cookie: true,
      refresh_cookie_path: refresh.refresh_cookie_path,
    };
    const route = (key: string, method: string, plugin: ManifestObject) => ({
      key,
      uri: `/sso/${key}`,
      methods: [method],
      terminal: true,
      plugins: { "iam-sso-callback": plugin },
    });
    const publish = (routes: ManifestObject[]) =>
      apply({ service: {}, routes }, { TENDER_SSO_SECRET: "callback-test-secret" });

    const routes = [
      route("legacy-callback", "GET", callback),
      route("callback", "GET", pkceCallback),
      route("login", "GET", login),
      route("refresh", "POST", refresh),
    ];
    const published = await publish(routes);
    expect(published.status).toBe(200);
    const { resources: before } = await remote.read();
    for (const { key, methods, plugins } of routes) {
      const plugin = plugins["iam-sso-callback"];
      expect(before.routes.find(({ id }) => id === `tender.${key}.test`)).toMatchObject({
        methods,
        plugins: {
          "iam-sso-callback": plugin.client_secret ? { ...plugin, client_secret: "callback-test-secret" } : plugin,
        },
      });
    }

    const invalidRoutes = [
      route("legacy-callback", "GET", { ...callback, timeout_ms: 499 }),
      route("callback", "GET", { ...pkceCallback, authorize_endpoint: login.authorize_endpoint }),
      route("callback", "GET", { ...callback, refresh_token_cookie: true }),
      route("callback", "GET", { ...callback, refresh_token_cookie: true, refresh_cookie_path: "/" }),
      route("login", "GET", { ...login, client_secret: callback.client_secret }),
      route("login", "GET", { ...login, refresh_token_cookie: true }),
      route("login", "GET", { mode: "login", client_code: login.client_code }),
      route("refresh", "POST", {
        mode: "refresh",
        client_code: refresh.client_code,
        client_secret: refresh.client_secret,
      }),
      route("refresh", "POST", {
        mode: "refresh",
        client_code: refresh.client_code,
        client_secret: refresh.client_secret,
        token_refresh_endpoint: refresh.token_refresh_endpoint,
      }),
      route("refresh", "POST", { ...refresh, refresh_cookie_path: "/" }),
      route("refresh", "POST", { ...refresh, pkce_enabled: true }),
      route("refresh", "POST", { ...refresh, mode: "rotate" }),
    ];
    for (const invalid of invalidRoutes) {
      const rejected = await publish(routes.map((current) => (current.key === invalid.key ? invalid : current)));
      const body = await rejected.json();
      expect(rejected.status).toBe(502);
      expect(body).toMatchObject({ code: "GATEWAY_APPLY_ROLLED_BACK", data: { outcome: "rolled_back" } });
      const { resources: after } = await remote.read();
      expect(comparable(after)).toEqual(comparable(before));
    }
  });
}, 180_000);

test("real APISIX validates internal auth routes and rolls back rejected changes", async () => {
  await withApisixFixture(async (fixture) => {
    const { remote, apply } = await createTenderPublisher(fixture);
    const publish = (plugin: ManifestObject, desc: string) =>
      apply({
        service: {},
        upstreams: [{ key: "api", type: "roundrobin", nodes: { "127.0.0.1:30000": 1 }, desc }],
        routes: [
          {
            key: "internal",
            uri: "/internal/*",
            upstream: "api",
            plugins: { "iam-internal-auth": plugin },
          },
        ],
      });

    const authz_endpoint = "https://iam.example.test/internal/authz";
    const plugin = { authz_endpoint, allowed_clients: ["采购 🚚/+&=", "🚚".repeat(64)], timeout_ms: 500 };
    expect((await publish(plugin, "initial")).status).toBe(200);
    const { resources: before } = await remote.read();
    expect(before.routes.find(({ id }) => id === "tender.internal.test")).toMatchObject({
      plugins: { "iam-internal-auth": plugin },
    });
    for (const invalid of [
      {},
      { authz_endpoint: "http:///internal/authz" },
      { authz_endpoint: "https://user@iam.example.test/internal/authz" },
      { authz_endpoint: `${authz_endpoint}#fragment` },
      { authz_endpoint, allowed_clients: [] },
      { authz_endpoint, allowed_clients: ["duplicate", "duplicate"] },
      { authz_endpoint, allowed_clients: ["界".repeat(65)] },
      { authz_endpoint, strip_apikey: "false" },
      { authz_endpoint, timeout_ms: 15001 },
      { authz_endpoint, unexpected: true },
    ]) {
      const rejected = await publish(invalid, "changed");
      expect(rejected.status, JSON.stringify(invalid)).toBe(502);
      expect(await rejected.json()).toMatchObject({
        code: "GATEWAY_APPLY_ROLLED_BACK",
        data: { outcome: "rolled_back" },
      });
      expect(comparable((await remote.read()).resources)).toEqual(comparable(before));
    }
  });
}, 180_000);

for (const plugin of ["iam-sso-callback", "iam-internal-auth"]) {
  test(`${plugin} verifies schema and request handling in OpenResty`, async () => {
    const repoRoot = resolve(import.meta.dir, "../../../..");
    const script = resolve(import.meta.dir, `${plugin}.resty.sh`);
    const process = Bun.spawn(["bash", script], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    expect({ exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 });
  }, 60_000);
}

test("real APISIX restores seven writable pre-states after prune failure and preserves unrelated resources", async () => {
  await withApisixFixture(async (fixture) => {
    const database = getDatabase();
    await seedGatewayClient(database, {
      clientCode: "iam",
      clientName: "IAM",
      clientSecret: "client-secret",
      status: ClientStatus.Enable,
    });
    let rejectDelete = false;
    const journal: Array<{ method: string; kind: string; status: number }> = [];
    const childLists: Array<{ status: number; fields: string[]; errorCode: unknown; missingKey: boolean }> = [];
    const remote = new ApisixAdminClient({
      adminUrl: fixture.adminUrl,
      adminKey: fixture.adminKey,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const kind = url.pathname.split("/").at(-2) ?? "";
        if (
          rejectDelete &&
          init?.method === "DELETE" &&
          kind === "upstreams" &&
          url.pathname.endsWith("iam.api.test")
        ) {
          rejectDelete = false;
          journal.push({ method: "DELETE", kind, status: 400 });
          return new Response("controlled rejection", { status: 400 });
        }
        const response = await fetch(input, init);
        if (init?.method === "GET" && url.pathname.endsWith("/credentials")) {
          const detail = await response.clone().json();
          childLists.push({
            status: response.status,
            fields: Object.keys(detail),
            errorCode: detail.error_code,
            missingKey: JSON.stringify(detail).includes("Key not found"),
          });
        }
        if (init?.method !== "GET") journal.push({ method: init?.method ?? "GET", kind, status: response.status });
        return response;
      },
    });
    const service = createGatewayService({
      gatewayEnv: "test",
      credentials: createClientCredentialReader(database.sql),
      remote,
      writer: remote,
    });
    const app = createGatewayApp({ service });
    const variables = { TLS_CERT: certificate, TLS_PRIVATE_KEY: privateKey, CONSUMER_KEY: "consumer-test-key" };
    const request = (yaml: string, prune = false) =>
      app.request("/apply", {
        method: "POST",
        headers: { "content-type": "application/json", apikey: "client-secret" },
        body: JSON.stringify({ scope: "test:iam", yaml, variables, prune }),
      });
    const initial = source("first");
    const published = await request(stringify(initial));
    const publishedBody = await published.json();
    expect(published.status, JSON.stringify({ code: publishedBody.code, journal })).toBe(200);
    await remote.upsert("consumers", "prior_consumer", {
      username: "prior_consumer",
      plugins: { "key-auth": { key: "previous-consumer-key" } },
      labels: { managed_by: "shgas-iam", source: "repo-manifest", app: "iam", env: "test" },
    });
    await remote.upsert("upstreams", "unmanaged", { nodes: { "127.0.0.1:30001": 1 }, type: "roundrobin" });
    const { resources: before } = await remote.read();
    journal.length = 0;
    rejectDelete = true;
    const response = await request("service: {}", true);
    const body = await response.json();
    expect(response.status, JSON.stringify({ code: body.code, journal })).toBe(502);
    expect(body.data, JSON.stringify({ code: body.code, childLists })).toMatchObject({ outcome: "rolled_back" });
    const { resources: after } = await remote.read();
    expect(comparable(after)).toEqual(comparable(before));
    const restored = new Set(journal.filter((item) => item.method === "PUT").map((item) => item.kind));
    expect(restored).toEqual(new Set(resourceDefinitions.map((definition) => definition.kind)));
    expect(journal.every((item) => item.status < 300 || item.status === 400)).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/BEGIN|consumer-key|client-secret/);
  });
}, 180_000);

test("real APISIX removes newly created targets after a rejected route write", async () => {
  await withApisixFixture(async (fixture) => {
    let failRoute = true;
    const remote = new ApisixAdminClient({
      adminUrl: fixture.adminUrl,
      adminKey: fixture.adminKey,
      fetch: async (input, init) => {
        if (failRoute && init?.method === "PUT" && new URL(String(input)).pathname.includes("/routes/")) {
          failRoute = false;
          return new Response("controlled rejection", { status: 400 });
        }
        return fetch(input, init);
      },
    });
    const app = createGatewayApp({
      service: createGatewayService({
        gatewayEnv: "test",
        credentials: {
          readByClientCode: async () => ({
            clientSecret: "client-secret",
            status: ClientStatus.Enable,
            isDelete: false,
          }),
        },
        remote,
        writer: remote,
      }),
    });
    await remote.upsert("upstreams", "unmanaged", { nodes: { "127.0.0.1:30001": 1 }, type: "roundrobin" });
    const { resources: before } = await remote.read();
    const desired = source("new");
    const response = await app.request("/apply", {
      method: "POST",
      headers: { "content-type": "application/json", apikey: "client-secret" },
      body: JSON.stringify({
        scope: "test:iam",
        yaml: stringify(desired),
        variables: { TLS_CERT: certificate, TLS_PRIVATE_KEY: privateKey, CONSUMER_KEY: "consumer-test-key" },
      }),
    });
    const body = await response.json();
    expect(response.status).toBe(502);
    expect(body.data.outcome).toBe("rolled_back");
    const { resources: after } = await remote.read();
    expect(comparable(after)).toEqual(comparable(before));
  });
}, 180_000);
