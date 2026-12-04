import { expect, test } from "bun:test";
import { GatewayError } from "../services/gateway/gateway.error";
import { writableSnapshot } from "../services/gateway/gateway-snapshot";
import type { ManifestObject, ResourceKind } from "../types";

test.each([
  { name: "null upstream nodes", kind: "upstreams", value: { id: "old", nodes: null } },
  { name: "an upstream node without its weight", kind: "upstreams", value: { id: "old", nodes: [{ host: "old" }] } },
  { name: "negative upstream node weight", kind: "upstreams", value: { id: "old", nodes: { "old:80": -1 } } },
  { name: "incomplete upstream discovery", kind: "upstreams", value: { id: "old", service_name: "api" } },
  {
    name: "ambiguous upstream routing",
    kind: "upstreams",
    value: { id: "old", nodes: {}, service_name: "api", discovery_type: "dns" },
  },
  { name: "a route without a URI", kind: "routes", value: { id: "old", plugins: {} } },
  { name: "empty route URIs", kind: "routes", value: { id: "old", uris: [], plugins: {} } },
  { name: "ambiguous route URIs", kind: "routes", value: { id: "old", uri: "/old", uris: ["/old"], plugins: {} } },
  { name: "a route without an action", kind: "routes", value: { id: "old", uri: "/old" } },
  { name: "a plugin config without plugins", kind: "plugin_configs", value: { id: "old" } },
  { name: "a malformed plugin config", kind: "plugin_configs", value: { id: "old", plugins: [] } },
  { name: "a malformed service plugin map", kind: "services", value: { id: "old", plugins: [] } },
  { name: "an incomplete service upstream", kind: "services", value: { id: "old", upstream: {} } },
  { name: "an incomplete route upstream", kind: "routes", value: { id: "old", uri: "/old", upstream: {} } },
  { name: "an invalid consumer username", kind: "consumers", value: { username: "old.invalid" } },
  { name: "a malformed consumer plugin map", kind: "consumers", value: { username: "old", plugins: [] } },
  { name: "server TLS without SNI", kind: "ssls", value: { id: "old", cert: "certificate", key: "encrypted-key" } },
  {
    name: "ambiguous server TLS SNI",
    kind: "ssls",
    value: { id: "old", cert: "certificate", key: "encrypted-key", sni: "old.invalid", snis: ["old.invalid"] },
  },
  {
    name: "incomplete TLS client verification",
    kind: "ssls",
    value: { id: "old", cert: "certificate", key: "encrypted-key", snis: ["old.invalid"], client: {} },
  },
] satisfies Array<{ name: string; kind: ResourceKind; value: ManifestObject }>)("rejects $name", ({ kind, value }) => {
  const id = value.username === "old.invalid" ? "old.invalid" : "old";
  let failure: unknown;
  try {
    writableSnapshot({ kind, id }, value);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(GatewayError);
  expect(failure).toMatchObject({ code: "GATEWAY_SNAPSHOT_INVALID", status: 502 });
});

test.each([
  { name: "empty node maps", kind: "upstreams", value: { id: "old", nodes: {} } },
  { name: "empty node arrays", kind: "upstreams", value: { id: "old", nodes: [] } },
  {
    name: "node arrays without an optional port",
    kind: "upstreams",
    value: { id: "old", nodes: [{ host: "old", weight: 1 }] },
  },
  { name: "discovery upstreams", kind: "upstreams", value: { id: "old", service_name: "old", discovery_type: "dns" } },
  { name: "multiple route URIs", kind: "routes", value: { id: "old", uris: ["/old", "/prior"], plugins: {} } },
  { name: "a service with no optional configuration", kind: "services", value: { id: "old" } },
  { name: "an empty plugin config", kind: "plugin_configs", value: { id: "old", plugins: {} } },
  {
    name: "plugin-owned metadata",
    kind: "plugin_metadata",
    value: { id: "opentelemetry", resource: { nested: { key: "opaque-value" } } },
  },
  { name: "a consumer with no optional configuration", kind: "consumers", value: { username: "old" } },
  {
    name: "server TLS with an opaque encrypted key",
    kind: "ssls",
    value: { id: "old", cert: "certificate", key: "encrypted-key", sni: "old.invalid" },
  },
  {
    name: "client TLS without SNI",
    kind: "ssls",
    value: { id: "old", type: "client", cert: "certificate", key: "encrypted-key" },
  },
] satisfies Array<{ name: string; kind: ResourceKind; value: ManifestObject }>)(
  "preserves $name in a detached writable snapshot",
  ({ kind, value }) => {
    const id = kind === "plugin_metadata" ? "opentelemetry" : "old";
    const remote = { ...value, create_time: 1, update_time: 2, modifiedIndex: 3 };
    const output = writableSnapshot({ kind, id }, remote);
    expect(output).toEqual(value);
    expect(output).not.toBe(remote);
    expect(remote).toMatchObject({ create_time: 1, update_time: 2, modifiedIndex: 3 });
  },
);

test("rejects a snapshot for a different target", () => {
  expect(() => writableSnapshot({ kind: "services", id: "target" }, { id: "other" })).toThrow(GatewayError);
});

test("rejects a snapshot that cannot be serialized for APISIX", () => {
  expect(() => writableSnapshot({ kind: "services", id: "target" }, { id: "target", extension: 1n })).toThrow(
    GatewayError,
  );
});
