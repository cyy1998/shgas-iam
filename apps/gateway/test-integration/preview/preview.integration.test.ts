import { expect, test } from "bun:test";
import { ClientStatus } from "@iam/contracts-core";
import { runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { ApisixAdminClient } from "../../src/adapters/apisix/apisix-admin-client";
import { createGatewayService } from "../../src/application/gateway.service";
import { createGatewayComposition } from "../../src/composition";
import { resourceDefinitions } from "../../src/domain/resources";
import { createGatewayApp } from "../../src/http/app";
import { parseGatewayEnv } from "../../src/platform/env";
import { withApisixFixture } from "../support/apisix.fixture";
import { seedGatewayClient, useGatewayTestDatabase } from "../support/database.fixture";
import { certificate, privateKey } from "../support/tls.fixture";

const getDatabase = useGatewayTestDatabase();

test("authenticated HTTP preview reads seven real APISIX resource kinds and leaves their values intact", async () => {
  await withApisixFixture(async (fixture) => {
    const database = getDatabase();
    const composition = createGatewayComposition(
      parseGatewayEnv({
        IAM_GATEWAY_ENV: "test",
        IAM_GATEWAY_DATABASE_URL: database.databaseUrl,
        IAM_GATEWAY_APISIX_ADMIN_URL: fixture.adminUrl,
        IAM_GATEWAY_APISIX_ADMIN_KEY: fixture.adminKey,
      }),
    );
    const client = new ApisixAdminClient({ adminUrl: fixture.adminUrl, adminKey: fixture.adminKey });
    await runWithOwnedTestResources(async (lifecycle) => {
      lifecycle.registerCleanup(() => composition.close());
      await seedGatewayClient(database, {
        clientCode: "tender",
        clientName: "Tender",
        clientSecret: "integration-client-key",
        status: ClientStatus.Enable,
      });
      await client.upsert("upstreams", "tender.api.test", {
        id: "tender.api.test",
        type: "roundrobin",
        nodes: { "127.0.0.1:30000": 1 },
      });
      await client.upsert("plugin_metadata", "opentelemetry", {
        id: "opentelemetry",
        collector: { address: "127.0.0.1:4318" },
      });
      await client.upsert("plugin_configs", "fixture-plugins", { plugins: { "proxy-rewrite": { uri: "/fixture" } } });
      await client.upsert("services", "tender.test", {
        id: "tender.test",
        name: "tender.test",
        labels: { managed_by: "shgas-iam", source: "repo-manifest", env: "test", app: "tender" },
      });
      await client.upsert("consumers", "fixture-consumer", {
        username: "fixture-consumer",
        plugins: { "key-auth": { key: "consumer-test-key" } },
      });
      await client.upsert("ssls", "fixture-tls", {
        cert: certificate,
        key: privateKey,
        snis: ["gateway.integration.invalid"],
      });
      await client.upsert("routes", "fixture-route", {
        uri: "/fixture",
        upstream_id: "tender.api.test",
        plugin_config_id: "fixture-plugins",
        service_id: "tender.test",
      });
      const { resources: before } = await client.read();
      for (const definition of resourceDefinitions) expect(before[definition.kind].length).toBeGreaterThan(0);
      const request = (endpoint: string, options = {}) =>
        composition.app.request(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", apikey: "integration-client-key" },
          body: JSON.stringify({ scope: "test:tender", yaml: "service: {}", ...options }),
        });
      const mismatch = await request("/apply", { scope: "prod:tender" });
      expect(mismatch.status).toBe(400);
      expect((await mismatch.json()).code).toBe("GATEWAY_SCOPE_ENV_MISMATCH");
      const diff = await request("/diff");
      const diffBody = await diff.json();
      expect(diff.status).toBe(200);
      expect(diffBody.data.plan.creates).toEqual([]);
      expect(diffBody.data.plan.updates).toEqual([]);
      expect(new Set(diffBody.data.plan.ignored.map((item: { kind: string }) => item.kind))).toEqual(
        new Set(["upstreams", "plugin_metadata", "plugin_configs", "consumers", "ssls", "routes"]),
      );
      const dryRun = await request("/apply", { dryRun: true, prune: true });
      const preview = await dryRun.json();
      expect(dryRun.status).toBe(200);
      expect(preview.data).toMatchObject({ outcome: "preview", dryRun: true, prune: true, plan: diffBody.data.plan });
      expect(JSON.stringify(preview)).not.toMatch(
        /consumer-test-key|integration-client-key|BEGIN|collector|127\.0\.0\.1/,
      );
      const { resources: after } = await client.read();
      expect(after).toEqual(before);
    });
  });
}, 180_000);

test("ownership conflicts preserve existing APISIX resources intact", async () => {
  await withApisixFixture(async (fixture) => {
    const admin = new ApisixAdminClient(fixture);
    const labels = { managed_by: "shgas-iam", source: "repo-manifest", env: "test", app: "iam" };
    await admin.upsert("plugin_metadata", "opentelemetry", {
      id: "opentelemetry",
      collector: { address: "127.0.0.1:4318" },
    });
    await admin.upsert("services", "iam.test", { name: "other-service", labels: { ...labels, app: "other" } });
    await admin.upsert("routes", "iam.api.test", {
      uri: "/dynamic/*",
      plugins: { "request-id": {} },
      upstream: { type: "roundrobin", nodes: { "127.0.0.1:30000": 1 } },
      labels: { ...labels, source: "dynamic-registry" },
    });
    await admin.upsert("upstreams", "iam.stale.test", { type: "roundrobin", nodes: { "127.0.0.1:30000": 1 }, labels });

    const conflicts = [
      { kind: "plugin_metadata", id: "opentelemetry", reason: "unmanaged" },
      { kind: "services", id: "iam.test", reason: "out_of_scope" },
      { kind: "routes", id: "iam.api.test", reason: "dynamic" },
    ];
    const readConflictingResources = () =>
      Promise.all(
        conflicts.map(async ({ kind, id }) => {
          const response = await fetch(`${fixture.adminUrl}/${kind}/${id}`, {
            headers: { "X-API-KEY": fixture.adminKey },
            signal: fixture.signal,
          });
          expect(response.status).toBe(200);
          return await response.json();
        }),
      );
    const before = await readConflictingResources();
    const writes: string[] = [];
    const remote = new ApisixAdminClient({
      ...fixture,
      fetch(input, init) {
        if (init?.method === "PUT" || init?.method === "DELETE") writes.push(init.method);
        return fetch(input, init);
      },
    });
    const app = createGatewayApp({
      service: createGatewayService({
        gatewayEnv: "test",
        credentials: {
          async readByClientCode() {
            return { clientSecret: "test-key", status: ClientStatus.Enable, isDelete: false };
          },
        },
        remote,
        writer: remote,
      }),
    });
    const yaml = `service: {}
plugin_metadata:
  - key: opentelemetry
    collector: { address: "127.0.0.1:4319" }
upstreams:
  - key: api
    nodes: { "127.0.0.1:30000": 1 }
routes:
  - key: api
    uri: /declared/*
    upstream: api
    plugins: { request-id: {} }
`;
    const request = (endpoint: string, options = {}) =>
      app.request(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", apikey: "test-key" },
        body: JSON.stringify({ scope: "test:iam", yaml, ...options }),
      });

    const diff = await request("/diff");
    const preview = await diff.json();
    expect(diff.status).toBe(200);
    expect(preview.data.plan).toEqual({
      creates: [{ kind: "upstreams", id: "iam.api.test" }],
      updates: [],
      deletes: [{ kind: "upstreams", id: "iam.stale.test" }],
      ignored: [],
      conflicts,
      trafficConflicts: [],
    });
    const response = await request("/apply", { prune: true });
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body.code).toBe("GATEWAY_OWNERSHIP_CONFLICT");
    expect(body.data).toEqual({ conflicts, writeAttempted: false });
    expect(writes).toEqual([]);
    const after = await readConflictingResources();
    expect(after).toEqual(before);
  });
}, 180_000);

test("HTTP diff includes every real APISIX upstream across list pages", async () => {
  await withApisixFixture(async (fixture) => {
    const pages: string[] = [];
    const observations: Array<{ page: string; total: unknown; count: number }> = [];
    const client = new ApisixAdminClient({
      adminUrl: fixture.adminUrl,
      adminKey: fixture.adminKey,
      pageSize: 10,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === "GET" && url.pathname.endsWith("/upstreams")) pages.push(url.search);
        const response = await fetch(input, init);
        if (init?.method === "GET") {
          const body = await response.clone().json();
          observations.push({ page: url.pathname + url.search, total: body.total, count: body.list?.length });
        }
        return response;
      },
    });
    for (let index = 0; index < 11; index++)
      await client.upsert("upstreams", `fixture-${index}`, { nodes: { "127.0.0.1:30000": 1 }, type: "roundrobin" });
    const app = createGatewayApp({
      service: createGatewayService({
        gatewayEnv: "test",
        credentials: {
          async readByClientCode() {
            return { clientSecret: "test-key", status: ClientStatus.Enable, isDelete: false };
          },
        },
        remote: client,
      }),
    });
    const response = await app.request("/diff", {
      method: "POST",
      headers: { "content-type": "application/json", apikey: "test-key" },
      body: JSON.stringify({ scope: "test:tender", yaml: "service: {}" }),
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(observations)).toBe(200);
    expect(new Set(body.data.plan.ignored.map((item: { id: string }) => item.id))).toEqual(
      new Set(Array.from({ length: 11 }, (_, index) => `fixture-${index}`)),
    );
    expect(pages).toEqual(["?page=1&page_size=10", "?page=2&page_size=10"]);
  });
}, 180_000);
