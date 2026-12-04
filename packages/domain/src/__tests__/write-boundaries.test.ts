import { expect, test } from "bun:test";
import { UserType } from "@iam/contracts";
import { validateClientDelegationCandidate } from "@iam/domain/client-delegation";
import { UserCreateDtoSchema } from "@iam/domain/user";
import { DomainBusinessError } from "../errors";

test("user creation normalizes identifiers and bounds the username after trimming", () => {
  const username = "u".repeat(64);
  const input = { username: ` ${username} `, name: " User ", password: "secret", userType: UserType.Formal };

  expect(UserCreateDtoSchema.parse({ ...input, mobile: " ", wxId: " wx-user " })).toMatchObject({
    username,
    name: "User",
    mobile: null,
    wxId: "wx-user",
  });
  expect(UserCreateDtoSchema.safeParse({ ...input, username: `${username}u` }).success).toBe(false);
  expect(UserCreateDtoSchema.safeParse({ ...input, username: " " }).success).toBe(false);
});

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
