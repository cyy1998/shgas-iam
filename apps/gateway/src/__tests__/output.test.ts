import { describe, expect, it } from "bun:test";
import { serializePlan } from "../domain/output";
import { repoObject } from "./test-helpers";

describe("apisix sync JSON output", () => {
  it("serializes ignored entries and conflicts with reasons while omitting resource contents", () => {
    const output = serializePlan({
      invalidScopeItems: [],
      creates: [],
      updates: [],
      deletes: [],
      ignored: [{ kind: "routes", id: "route-a", reason: "dynamic", remote: repoObject({ id: "route-a" }) }],
      trafficConflicts: [],
      conflicts: [{ kind: "services", id: "service-a", reason: "unmanaged", remote: { id: "service-a" } }],
    });

    expect(output).toEqual({
      creates: [],
      updates: [],
      deletes: [],
      ignored: [{ kind: "routes", id: "route-a", reason: "dynamic" }],
      trafficConflicts: [],
      conflicts: [{ kind: "services", id: "service-a", reason: "unmanaged" }],
    });
  });
});
