import { ClientDelegationStatus as Status } from "@iam/contracts-core";
import { expect, it } from "vitest";
import { delegationStatuses, isDelegationWriteUnconfirmed, matchesState, periodState } from "../delegation";

it("includes both endpoints in the active period and excludes paused and ended delegations", () => {
  const row = { startTime: new Date(100), endTime: new Date(200), status: Status.Enable };
  expect(periodState(row, 99)).toBe("scheduled");
  expect(matchesState(row, "active", 100)).toBe(true);
  expect(matchesState(row, "active", 200)).toBe(true);
  expect(periodState(row, 201)).toBe("expired");
  const paused = { ...row, status: Status.Pause };
  expect(matchesState(paused, "active", 150)).toBe(false);
  expect(matchesState(paused, "expired", 201)).toBe(true);
  expect(matchesState({ ...row, status: Status.Disable }, "expired", 201)).toBe(false);
});

it("requests both open statuses for time filters and exact statuses otherwise", () => {
  expect(delegationStatuses("scheduled")).toEqual([Status.Enable, Status.Pause]);
  expect(delegationStatuses("expired")).toEqual([Status.Enable, Status.Pause]);
  expect(delegationStatuses("active")).toEqual([Status.Enable]);
  expect(delegationStatuses("paused")).toEqual([Status.Pause]);
  expect(delegationStatuses("ended")).toEqual([Status.Disable]);
});

it("only treats explicit rejections as confirmed failures", () => {
  for (const status of [400, 401, 403, 404, 409, 422]) expect(isDelegationWriteUnconfirmed(status)).toBe(false);
  for (const status of [undefined, 429, 500]) expect(isDelegationWriteUnconfirmed(status)).toBe(true);
});
