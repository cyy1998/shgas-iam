import { expect, test } from "bun:test";
import {
  type DelegationFilter,
  observeDelegations,
  ClientDelegationStatus as Status,
} from "@iam/contracts-core/delegation";

const open = [Status.Enable, Status.Pause];
const records = [...open, Status.Disable].map((status) => ({
  status,
  startTime: new Date(100),
  endTime: new Date(200),
}));
const current = { period: "current", scheduled: [], active: [Status.Enable], expired: [] } as const;
for (const { at, period, scheduled, active, expired, refreshAfterMs } of [
  { at: 99, period: "scheduled", scheduled: open, active: [], expired: [], refreshAfterMs: 1 },
  { at: 100, ...current, refreshAfterMs: 101 },
  { at: 150, ...current, refreshAfterMs: 51 },
  { at: 200, ...current, refreshAfterMs: 1 },
  { at: 201, period: "expired", scheduled: [], active: [], expired: open, refreshAfterMs: undefined },
] as const) {
  test(`separates manual status from the ${period} period at ${at} for [100, 200]`, () => {
    const result = observeDelegations(records, "all", at);
    expect(result.refreshAfterMs).toBe(refreshAfterMs);
    expect(result.rows.map((row) => row.state)).toEqual([
      { manual: "enabled", period, active: period === "current" },
      { manual: "paused", period, active: false },
      { manual: "ended", period, active: false },
    ]);
    const statuses = (filter: DelegationFilter): readonly Status[] =>
      observeDelegations(records, filter, at).rows.map((row) => row.status);
    expect(statuses("open")).toEqual(open);
    expect(statuses("scheduled")).toEqual(scheduled);
    expect(statuses("active")).toEqual(active);
    expect(statuses("paused")).toEqual([Status.Pause]);
    expect(statuses("expired")).toEqual(expired);
    expect(statuses("ended")).toEqual([Status.Disable]);
  });
}

test("uses the earliest change even when its row is hidden by the current filter", () => {
  const future = {
    status: Status.Enable,
    startTime: new Date(151).toISOString(),
    endTime: new Date(300).toISOString(),
  };
  const result = observeDelegations([...records, future], "active", 150);
  expect(result.rows).toHaveLength(1);
  expect(result.refreshAfterMs).toBe(1);
});

test("bounds long waits to a signed 32-bit timer delay", () => {
  const future = { status: Status.Enable, startTime: "2050-01-01T00:00:00Z", endTime: "2050-01-02T00:00:00Z" };
  expect(observeDelegations([future], "all", 0).refreshAfterMs).toBe(2_147_483_647);
});
