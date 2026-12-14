import { expect, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import {
  type ClientDelegationResolutionRow,
  createResolutionCore,
  observeClientDelegations,
} from "../internal/resolution-core";

const input = { usernames: ["alice", "carol"], orgCode: "ROOT", clientId: 3 };
const assigned = {
  username: "alice",
  delegateeUsername: "bob",
  delegationId: 1,
  delegatorUserId: 10,
  delegateeUserId: 20,
  organizationScopeId: 30,
  userRecognized: true,
  organizationRecognized: true,
  delegateeRecognized: true,
  scopeOrganizationRecognized: true,
} satisfies ClientDelegationResolutionRow;
const unassigned = {
  username: "carol",
  delegateeUsername: null,
  delegationId: null,
  delegatorUserId: null,
  delegateeUserId: null,
  organizationScopeId: null,
  userRecognized: true,
  organizationRecognized: true,
  delegateeRecognized: false,
  scopeOrganizationRecognized: false,
} satisfies ClientDelegationResolutionRow;

function resolve(rows: ClientDelegationResolutionRow[]) {
  return createResolutionCore(
    {
      clock: { nowDate: () => new Date(100) },
      resolveCurrent: async ({ orgCode }) => observeClientDelegations(orgCode, rows),
    },
    () => false,
  ).execute(input);
}

test("direct resolution preserves input order and recognized users without any delegation", async () => {
  expect(await resolve([assigned, unassigned])).toEqual([
    { username: "alice", delegateeUsername: "bob" },
    { username: "carol", delegateeUsername: null },
  ]);
});

test("missing users and organizations reject the complete batch before integrity failures", async () => {
  expect(
    await captureRejection(
      resolve([
        { ...assigned, organizationRecognized: false, delegateeRecognized: false },
        { ...unassigned, userRecognized: false, organizationRecognized: false },
      ]),
    ),
  ).toMatchObject({
    missingInputs: { usernames: ["carol"], orgCodes: ["ROOT"] },
  });
});

test("reports ambiguity, self delegation and both broken references without returning partial results", async () => {
  expect(
    await captureRejection(
      resolve([
        { ...assigned, delegateeUserId: 10, delegateeUsername: "alice" },
        {
          ...assigned,
          delegationId: 2,
          delegateeRecognized: false,
          scopeOrganizationRecognized: false,
          delegateeUsername: null,
        },
        unassigned,
      ]),
    ),
  ).toMatchObject({
    diagnostic: {
      failureCategory: "integrity-violation",
      violations: [
        { category: "ambiguous-delegation", username: "alice", delegationIds: [1, 2] },
        { category: "self-delegation", username: "alice", delegationId: 1 },
        {
          category: "invalid-reference",
          username: "alice",
          delegationId: 2,
          relation: "delegatee-user",
          referencedIds: [20],
        },
        {
          category: "invalid-reference",
          username: "alice",
          delegationId: 2,
          relation: "scope-organization",
          referencedIds: [30],
        },
      ],
    },
  });
});
