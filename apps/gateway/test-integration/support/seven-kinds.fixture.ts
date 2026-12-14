import { expect } from "bun:test";
import { stringify } from "yaml";
import type { ApisixAdminClient } from "../../src/adapters/apisix/apisix-admin-client";
import { resourceDefinitions } from "../../src/domain/resources";
import type { createApisixFaultProxy } from "./apisix-fault-proxy.fixture";
import type { GatewayProcessFixture } from "./gateway-process.fixture";
import { certificate, privateKey } from "./tls.fixture";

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

export async function verifySevenKinds(
  gateway: GatewayProcessFixture,
  remote: ApisixAdminClient,
  proxy: Awaited<ReturnType<typeof createApisixFaultProxy>>,
) {
  const input = {
    scope: "test:iam",
    yaml: stringify(source("first")),
    variables: { TLS_CERT: certificate, TLS_PRIVATE_KEY: privateKey, CONSUMER_KEY: "consumer-test-key" },
  };
  const { status, body } = await gateway.apply(input);
  expect(status, JSON.stringify({ code: body.code, journal: proxy.journal })).toBe(200);
  expect(body.data).toMatchObject({ outcome: "applied", written: true });
  const { resources: actual } = await remote.read();
  for (const definition of resourceDefinitions) expect(actual[definition.kind]).toHaveLength(1);
  expect(actual.ssls[0]?.key).toBeDefined();
  expect(JSON.stringify(body)).not.toMatch(/BEGIN|consumer-test-key|lifecycle-client-key|collector/);
  const credentialUrl = `${proxy.adminUrl}/consumers/iam_reader_test/credentials/child`;
  const childWrite = await fetch(credentialUrl, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ plugins: { "key-auth": { key: "child-consumer-key" } } }),
  });
  await childWrite.arrayBuffer();
  expect(childWrite.status).toBe(201);
  const readChild = async () => {
    const response = await fetch(credentialUrl);
    expect(response.status).toBe(200);
    return response.json();
  };
  const beforeChild = await readChild();
  const changed = source("first");
  const [consumer] = changed.consumers;
  if (!consumer) throw new Error("Expected the manifest to declare a consumer");
  consumer.desc = "updated";
  const updated = await gateway.apply({ ...input, yaml: stringify(changed) });
  expect(updated.status).toBe(200);
  const afterPutChild = await readChild();
  expect(afterPutChild).toEqual(beforeChild);
  const writes = () => proxy.journal.filter(({ method }) => method !== "GET");
  const writesBeforePrune = writes().length;
  const prune = await gateway.apply({ ...input, yaml: "service: {}", prune: true });
  expect(prune.status).toBe(502);
  expect(prune.body.code).toBe("GATEWAY_SNAPSHOT_INVALID");
  expect(writes()).toHaveLength(writesBeforePrune);
  const afterRejectedChild = await readChild();
  expect(afterRejectedChild).toEqual(beforeChild);
  const removed = await fetch(credentialUrl, { method: "DELETE" });
  await removed.arrayBuffer();
  expect(removed.status).toBe(200);
  const next = await gateway.apply({ ...input, yaml: "service: {}", prune: true });
  expect(next).toMatchObject({ status: 200, body: { data: { outcome: "applied", written: true } } });
  const { resources: afterPrune } = await remote.read();
  expect(afterPrune.consumers).toEqual([]);
  expect(afterPrune.ssls).toEqual([]);
  const unchanged = await gateway.apply({ ...input, yaml: "service: {}", prune: true });
  expect(unchanged).toMatchObject({ status: 200, body: { data: { outcome: "no_change", written: false } } });
}
