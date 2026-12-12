import { expect, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import {
  ClientDelegationResolutionInputNotFoundError,
  ClientDelegationResolutionUnavailableError,
  createResolveClientDelegationsUseCase,
} from "../resolve";

const input = { usernames: ["alice", "bob"], orgCode: "ORG", clientId: 1 };
const observedAt = new Date("2026-08-25T08:00:00.000Z");
const violation = {
  category: "ambiguous-delegation" as const,
  username: "alice",
  delegationIds: [10, 11],
};

test("reports unrecognized inputs before considering partial delegation results", async () => {
  const resolve = createResolveClientDelegationsUseCase({
    clock: { nowDate: () => observedAt },
    async resolveCurrent(query) {
      expect(query).toEqual({ ...input, observedAt });
      return {
        results: [{ username: "alice", delegateeUsername: "carol" }],
        missingInputs: { usernames: ["bob"], orgCodes: [] },
        integrityViolations: [violation],
      };
    },
  });

  const failure = await captureRejection(resolve.execute(input));
  expect(failure).toBeInstanceOf(ClientDelegationResolutionInputNotFoundError);
  expect(failure).toMatchObject({ missingInputs: { usernames: ["bob"], orgCodes: [] } });
});

test("rejects the entire resolution if recognized inputs have conflicting delegations", async () => {
  const resolve = createResolveClientDelegationsUseCase({
    clock: { nowDate: () => observedAt },
    async resolveCurrent() {
      return {
        results: [
          { username: "alice", delegateeUsername: "carol" },
          { username: "alice", delegateeUsername: "dave" },
          { username: "bob", delegateeUsername: null },
        ],
        missingInputs: { usernames: [], orgCodes: [] },
        integrityViolations: [violation],
      };
    },
  });

  const failure = await captureRejection(resolve.execute(input));
  expect(failure).toBeInstanceOf(ClientDelegationResolutionUnavailableError);
  expect(failure).toMatchObject({ diagnostic: { failureCategory: "integrity-violation", violations: [violation] } });
  expect(failure).not.toHaveProperty("cause");
});

test("keeps direct mutual delegations and explicit nulls in a full batch", async () => {
  const usernames = Object.freeze(["bob", "alice", ...Array.from({ length: 98 }, (_, i) => `user-${i}`)]);
  const results = Object.freeze([
    { username: "bob", delegateeUsername: "alice" },
    { username: "alice", delegateeUsername: "bob" },
    ...usernames.slice(2).map((username) => ({ username, delegateeUsername: null })),
  ]);
  const resolve = createResolveClientDelegationsUseCase({
    clock: { nowDate: () => observedAt },
    async resolveCurrent(query) {
      expect(query).toEqual({ ...input, usernames, observedAt });
      return { results, missingInputs: { usernames: [], orgCodes: [] }, integrityViolations: [] };
    },
  });

  const batch = await resolve.execute({ ...input, usernames });
  expect(batch).toHaveLength(100);
  expect(batch.slice(0, 3)).toEqual([
    { username: "bob", delegateeUsername: "alice" },
    { username: "alice", delegateeUsername: "bob" },
    { username: "user-0", delegateeUsername: null },
  ]);
  expect(batch.at(-1)).toEqual({ username: "user-97", delegateeUsername: null });
  batch.pop();
  expect(results).toHaveLength(100);
});

test("retains the original cause only for failures from the reader", async () => {
  for (const cause of [new Error("connection lost"), Object.assign(new Error("timeout"), { code: "57014" })]) {
    const resolve = createResolveClientDelegationsUseCase({
      clock: { nowDate: () => observedAt },
      async resolveCurrent() {
        throw cause;
      },
    });

    const failure = await captureRejection(resolve.execute(input));
    if (!(failure instanceof ClientDelegationResolutionUnavailableError)) throw failure;
    expect(failure.cause).toBe(cause);
    expect(failure.diagnostic.failureCategory).toBe("code" in cause ? "statement-timeout" : "persistence-failure");
  }
});
