import { expect, test } from "bun:test";
import { parseClientSnapshotMaintenanceArgs } from "../client-snapshot-maintenance";

test("targeted repair and offline maintenance use their production deadlines", () => {
  expect(parseClientSnapshotMaintenanceArgs(["repair", "--client-code", "iam-admin"])).toEqual({
    mode: "repair",
    clientCode: "iam-admin",
    deadlineMs: 10_000,
  });
  for (const mode of ["repair", "verify"] as const) {
    expect(parseClientSnapshotMaintenanceArgs([mode, "--all", "--writers-stopped", "--drained"])).toEqual({
      mode,
      clientCode: undefined,
      deadlineMs: 300_000,
    });
  }
});

test.each(
  [
    ["verify", "--client-code", "iam-admin"],
    ["repair", "--client-code", "iam-admin", "--all", "--writers-stopped", "--drained"],
    ["repair", "--all", "--writers-stopped"],
  ].map((argv) => ({ argv })),
)("rejects an ambiguous or unconfirmed Client snapshot scope %j", ({ argv }) => {
  expect(() => parseClientSnapshotMaintenanceArgs([...argv])).toThrow("Explicit maintenance scope required");
});
