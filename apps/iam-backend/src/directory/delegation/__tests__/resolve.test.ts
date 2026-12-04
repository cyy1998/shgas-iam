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
});
