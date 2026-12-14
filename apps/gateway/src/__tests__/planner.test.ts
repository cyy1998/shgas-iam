import { describe, expect, it } from "bun:test";
import { planChanges } from "../domain/planner";
import { createLoadedManifest, createResourceState, dynamicObject, repoObject } from "./test-helpers";

function inventory(resources: Parameters<typeof createResourceState>[0]) {
  return { resources: createResourceState(resources), invalidItems: [] };
}

describe("apisix sync planning", () => {
  it("a declared identity is protected even when it does not follow the generated format", () => {
    const manifest = createLoadedManifest({ routes: [{ id: "legacy" }] });
    const item = { kind: "routes", id: "legacy" } as const;
    const plan = planChanges(manifest, { resources: createResourceState({}), invalidItems: [item] });
    expect(plan.invalidScopeItems).toEqual([item]);
    expect(plan.ignored).toEqual([]);
  });

  it("plans creates, updates, delete candidates, and ignored objects by source label", () => {
    const desiredRoute = repoObject({ id: "route-a", uri: "/a/*" });
    const manifest = createLoadedManifest({
      routes: [desiredRoute],
    });

    const plan = planChanges(
      manifest,
      inventory({
        routes: [
          repoObject({ id: "route-a", uri: "/changed/*" }),
          repoObject({ id: "route-b", uri: "/removed/*" }),
          dynamicObject({ id: "route-c", uri: "/dynamic/*" }),
          { id: "route-d", uri: "/manual/*" },
        ],
      }),
    );

    expect(plan.creates).toHaveLength(0);
    expect(plan.updates.map((change) => change.id)).toEqual(["route-a"]);
    expect(plan.deletes.map((change) => change.id)).toEqual(["route-b"]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.ignored.map((change) => [change.id, change.reason])).toEqual([
      ["route-c", "dynamic"],
      ["route-d", "unmanaged"],
    ]);
  });

  it.each([
    { reason: "dynamic", remote: dynamicObject({ id: "route-a", uri: "/a/*" }) },
    { reason: "out_of_scope", remote: repoObject({ id: "route-a", uri: "/a/*", labels: { app: "other" } }) },
    { reason: "out_of_scope", remote: repoObject({ id: "route-a", uri: "/a/*", labels: { env: "prod" } }) },
    { reason: "unmanaged", remote: { id: "route-a", uri: "/a/*" } },
  ])("reports a $reason conflict even when the desired resource matches", ({ reason, remote }) => {
    for (const desired of [remote, { ...remote, uri: "/changed/*" }]) {
      const plan = planChanges(createLoadedManifest({ routes: [desired] }), inventory({ routes: [remote] }));

      expect(plan.conflicts).toMatchObject([{ kind: "routes", id: "route-a", reason }]);
      expect(plan.creates).toEqual([]);
      expect(plan.updates).toEqual([]);
      expect(plan.deletes).toEqual([]);
      expect(plan.ignored).toEqual([]);
    }
  });

  it("does not plan deletes for repo-managed objects outside the selected app scope", () => {
    const desiredRoute = repoObject({ id: "route-a", uri: "/a/*", labels: { env: "prod", app: "tender" } });
    const manifest = createLoadedManifest(
      {
        routes: [desiredRoute],
      },
      { env: "prod", app: "tender" },
    );

    const plan = planChanges(
      manifest,
      inventory({
        routes: [
          repoObject({ id: "route-a", uri: "/a/*", labels: { env: "prod", app: "tender" } }),
          repoObject({ id: "route-b", uri: "/iam/*", labels: { env: "prod", app: "iam" } }),
        ],
      }),
    );

    expect(plan.deletes).toHaveLength(0);
    expect(plan.ignored.map((change) => [change.id, change.reason])).toEqual([["route-b", "out_of_scope"]]);
  });

  it("never plans deletes for legacy plugin_metadata from a non-iam app scope", () => {
    const manifest = createLoadedManifest({}, { env: "test", app: "business" });
    const plan = planChanges(
      manifest,
      inventory({
        plugin_metadata: [repoObject({ id: "opentelemetry", labels: { env: "test", app: "business" } })],
      }),
    );

    expect(plan.deletes).toEqual([]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.ignored).toMatchObject([{ kind: "plugin_metadata", id: "opentelemetry", reason: "out_of_scope" }]);
  });

  it("ignores unreadable legacy plugin_metadata labeled for a non-iam scope", () => {
    const manifest = createLoadedManifest({}, { env: "test", app: "business" });
    const plan = planChanges(manifest, {
      resources: createResourceState({}),
      invalidItems: [{ kind: "plugin_metadata", id: "opentelemetry", labels: { env: "test", app: "business" } }],
    });

    expect(plan.invalidScopeItems).toEqual([]);
    expect(plan.ignored).toEqual([{ kind: "plugin_metadata", id: "opentelemetry", reason: "unreadable" }]);
  });
});
