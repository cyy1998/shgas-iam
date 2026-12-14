import { expect, test } from "bun:test";
import { planChanges } from "../domain/planner";
import type { ManifestObject, TrafficConflict } from "../domain/types";
import { createLoadedManifest, createResourceState, dynamicObject, repoObject } from "./test-helpers";

function routeConflicts(desired: ManifestObject, remote: ManifestObject) {
  return planChanges(createLoadedManifest({ routes: [{ id: "mine", ...desired }] }), {
    resources: createResourceState({ routes: [{ id: "theirs", ...remote }] }),
    invalidItems: [],
  }).trafficConflicts;
}

const exact = { uri: "/orders" };
const read = ["arg_mode", "==", "read"];
const enabled = ["arg_flag", "==", "1"];

test.each([
  [exact, exact],
  [exact, { uris: ["/else", "/ord*"] }],
  [{ uri: "/orders/*" }, { uri: "/orders/v1/*" }],
  [{ uri: "*" }, exact],
  [
    { ...exact, host: " API.Example " },
    { ...exact, hosts: [" ", "else", "*.example"] },
  ],
  [{ uri: " /orders " }, exact],
  [
    { ...exact, host: "*.example:443" },
    { ...exact, vars: [["http_host", "==", "api.example:443"]] },
  ],
  [
    { ...exact, hosts: ["*.example"] },
    { ...exact, vars: [["host", "==", "api.example:8080"]] },
  ],
  [
    { ...exact, host: "api.example" },
    { ...exact, host: "api.example:443" },
  ],
  [{ ...exact, host: "api.example:443" }, exact],
  [
    { ...exact, methods: ["get", "POST"] },
    { ...exact, methods: ["GET"] },
  ],
  [
    { ...exact, methods: [] },
    { ...exact, methods: ["DELETE"] },
  ],
  [
    { ...exact, vars: [read, enabled] },
    { ...exact, vars: [enabled, read, ["host", "==", "api.example"]] },
  ],
  [{ ...exact, vars: [read] }, exact],
])("detects route overlap in either direction for %j and %j", (left, right) => {
  const expected: TrafficConflict[] = [
    { kind: "routes", id: "mine", conflictingId: "theirs", owner: "unmanaged", reason: "route_overlap" },
  ];
  expect(routeConflicts(left, right)).toEqual(expected);
  expect(routeConflicts(right, left)).toEqual(expected);
});

test.each([
  [exact, { uri: "/orders/1" }],
  [exact, { uri: "/orders/*" }],
  [{ uri: "/a/*" }, { uri: "/b/*" }],
  [
    { ...exact, host: "api.example" },
    { ...exact, hosts: ["other.example"] },
  ],
  [
    { ...exact, host: "*.example" },
    { ...exact, host: "example" },
  ],
  [
    { ...exact, host: "*.example:80" },
    { ...exact, vars: [["http_host", "==", "api.example:8080"]] },
  ],
  [
    { ...exact, host: "api.example:80" },
    { ...exact, vars: [["host", "==", "api.example:443"]] },
  ],
  [
    { ...exact, methods: ["post"] },
    { ...exact, methods: ["GET"] },
  ],
  [
    { ...exact, vars: [read] },
    { ...exact, vars: [enabled] },
  ],
  [
    { ...exact, vars: [["host", "!=", "a"]] },
    { ...exact, vars: [["host", "!=", "b"]] },
  ],
])("keeps disjoint routes separate for %j and %j", (left, right) => {
  expect(routeConflicts(left, right)).toEqual([]);
  expect(routeConflicts(right, left)).toEqual([]);
});

test("only foreign IDs participate, with one sorted conflict per resource pair", () => {
  const manifest = createLoadedManifest({
    routes: [
      { id: "z", ...exact },
      { id: "a", uris: ["/orders", "/ord*"] },
    ],
    ssls: [{ id: "cert", snis: ["Example.test", "www.example.test", ""] }],
  });
  const resources = createResourceState({
    routes: [
      repoObject({ id: "owned", ...exact }),
      { id: "z", ...exact },
      dynamicObject({ id: "dynamic", uris: ["/orders", "/ord*"] }),
      repoObject({ id: "another", ...exact, labels: { app: "other" } }),
    ],
    ssls: [
      { id: "legacy", sni: "  EXAMPLE.TEST " },
      { id: "multiple", snis: ["example.test", "www.example.test"] },
      { id: "no-match", snis: ["", "  ", "*.example.test"] },
    ],
  });
  const plan = planChanges(manifest, { resources, invalidItems: [] });
  expect(plan.conflicts).toMatchObject([{ kind: "routes", id: "z", reason: "unmanaged" }]);
  expect(plan.trafficConflicts).toEqual([
    ...["a", "z"].flatMap<TrafficConflict>((id) => [
      { kind: "routes", id, conflictingId: "another", owner: "out_of_scope", reason: "route_overlap" },
      { kind: "routes", id, conflictingId: "dynamic", owner: "dynamic", reason: "route_overlap" },
    ]),
    { kind: "ssls", id: "cert", conflictingId: "legacy", owner: "unmanaged", reason: "sni_overlap" },
    { kind: "ssls", id: "cert", conflictingId: "multiple", owner: "unmanaged", reason: "sni_overlap" },
  ]);
});
