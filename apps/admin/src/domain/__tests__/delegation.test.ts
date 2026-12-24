import { ClientDelegationStatus as Status } from "@iam/contracts-core";
import { expect, it } from "vitest";
import { delegationStatuses, isDelegationWriteUnconfirmed } from "../delegation";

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
