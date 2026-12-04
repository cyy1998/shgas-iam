import { expect, test } from "bun:test";
import { DomainBusinessError } from "@backend/directory/domain";
import { validateClientDelegationCandidate } from "../delegation-rules";

test("a delegation requires distinct users and a forward interval", () => {
  const candidate = {
    delegatorUserId: 1,
    delegateeUserId: 2,
    startTime: new Date("2026-01-01"),
    endTime: new Date("2026-01-02"),
  };

  expect(() => validateClientDelegationCandidate(candidate)).not.toThrow();
  for (const change of [
    { delegateeUserId: 1 },
    { endTime: candidate.startTime },
    { endTime: new Date("2025-12-31") },
    { endTime: new Date(Number.NaN) },
  ]) {
    expect(() => validateClientDelegationCandidate({ ...candidate, ...change })).toThrow(DomainBusinessError);
  }
});
