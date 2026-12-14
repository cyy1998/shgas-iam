import { expect, test } from "bun:test";
import { DomainBusinessError } from "@backend/directory/domain";
import { ClientDelegationStatus, UserStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import {
  ClientDelegationConflictError,
  ClientDelegationEndedError,
  ClientDelegationNotFoundError,
} from "../client-delegation";
import {
  createDelegationCore,
  type DelegationAuditEvent,
  type DelegationRecord,
  type DelegationTransaction,
  prepareDelegationSearch,
} from "../internal/delegation-core";

const all = { kind: "all" } as const;
const self = { kind: "delegator", userId: 1 } as const;
const context = {
  actionPrefix: "sso",
  actor: { actorType: "user", actorUserId: 1 },
  requestContext: { requestId: "req-1" },
} as const;
const alice = { id: 1, username: "alice", name: "Alice", isDelete: false };
const bob = { id: 2, username: "bob", name: "Bob", isDelete: false };
const client = { id: 3, clientCode: "app", clientName: "App", isDelete: false };
const organizationScope = { id: 4, orgCode: "ROOT", orgName: "Root", isDelete: false };
const input = {
  delegatorUsername: "alice",
  delegateeUsername: "bob",
  clientId: 3,
  orgCode: "ROOT",
  startTime: new Date(100),
  endTime: new Date(200),
};

function fixture(overrides: Partial<DelegationTransaction> = {}) {
  const rows = new Map<number, DelegationRecord>();
  const audits: DelegationAuditEvent[] = [];
  const tx: DelegationTransaction = {
    async lockOwner(key) {
      if ("id" in key ? key.id !== alice.id : key.username !== alice.username) return null;
      return { ...alice, status: UserStatus.Enable };
    },
    async readEnabledReferences({ delegateeUsername, clientId, orgCode }) {
      return {
        delegateeUser: [alice, bob].find((user) => user.username === delegateeUsername) ?? null,
        client: clientId === client.id ? client : null,
        organizationScope: orgCode === organizationScope.orgCode ? organizationScope : null,
      };
    },
    readReferences: async () => ({ delegateeUser: bob, client, organizationScope }),
    locateOwner: async (id) => rows.get(id)?.delegatorUserId ?? null,
    lockDelegation: async (id) => rows.get(id) ?? null,
    async readOpenPeriods(candidate, excludeId) {
      return [...rows.values()].filter(
        (row) =>
          row.id !== excludeId &&
          row.status !== ClientDelegationStatus.Disable &&
          row.clientId === candidate.clientId &&
          row.delegatorUserId === candidate.delegatorUserId &&
          row.organizationScopeId === candidate.organizationScopeId,
      );
    },
    async insert(candidate) {
      const row = { ...candidate, id: rows.size + 1, createTime: new Date(0), updateTime: new Date(0) };
      rows.set(row.id, row);
      return row;
    },
    async update(id, patch) {
      const current = rows.get(id);
      if (!current) throw new Error("Missing delegation");
      const row = { ...current, ...patch, updateTime: new Date(1) };
      rows.set(id, row);
      return row;
    },
    async recordAudit(event) {
      audits.push(event);
    },
    ...overrides,
  };
  const commands = createDelegationCore({ transaction: (run) => run(tx) });
  return { ...commands, rows, audits };
}

test("self creation binds the actor, projects both users and audits the effective client", async () => {
  const { create, rows, audits } = fixture();
  const { result, changed } = await create({ ...input, delegatorUsername: undefined }, self, context);
  expect(changed).toBe(true);
  expect(result).toMatchObject({
    id: 1,
    delegatorUser: alice,
    delegateeUser: bob,
    client,
    organizationScope,
    status: ClientDelegationStatus.Enable,
  });
  expect(rows.get(1)).toMatchObject({ delegatorUserId: 1, delegateeUserId: 2, description: null });
  expect(audits).toEqual([
    {
      ...context.actor,
      ...context.requestContext,
      action: "sso.delegation.create",
      outcome: "success",
      targetType: "delegation",
      targetId: 1,
      details: { ...input, changed: true },
    },
  ]);
});

test("scope violations, missing or inactive references, self delegation and invalid periods never write", async () => {
  const { create, rows, audits } = fixture();
  for (const bad of [
    { delegatorUsername: undefined },
    { delegatorUsername: "unknown" },
    { delegateeUsername: "unknown" },
    { clientId: undefined },
    { clientId: 99 },
    { orgCode: "unknown" },
    { delegateeUsername: "alice" },
    { startTime: input.endTime },
  ])
    expect(await captureRejection(create({ ...input, ...bad }, all, context))).toBeInstanceOf(DomainBusinessError);
  expect(await captureRejection(create({ ...input, delegatorUsername: "bob" }, self, context))).toBeInstanceOf(
    DomainBusinessError,
  );
  expect(await captureRejection(create(input, { kind: "client", clientId: 9 }, context))).toBeInstanceOf(
    DomainBusinessError,
  );
  expect(
    await captureRejection(
      fixture({ lockOwner: async () => ({ ...alice, status: UserStatus.Pause }) }).create(input, all, context),
    ),
  ).toBeInstanceOf(DomainBusinessError);
  // @ts-expect-error A read-only recipient cannot become a writer through an untyped caller.
  expect(await captureRejection(create(input, { kind: "delegatee", userId: 2 }, context))).toBeInstanceOf(
    DomainBusinessError,
  );
  expect(rows.size).toBe(0);
  expect(audits).toEqual([]);
});

test("reads and locked updates enforce scope even with a store returning broader results", async () => {
  const { create, update, audits } = fixture();
  const { result } = await create({ ...input, clientId: undefined }, { kind: "client", clientId: 3 }, context);
  expect(result.clientId).toBe(3);
  for (const scope of [self, { kind: "client", clientId: 3 }, { kind: "delegatee", userId: 2 }] as const) {
    expect(prepareDelegationSearch({}, scope).includes(result)).toBe(true);
  }
  expect(prepareDelegationSearch({}, { kind: "delegatee", userId: 1 }).includes(result)).toBe(false);
  for (const scope of [
    { kind: "delegator", userId: 2 },
    { kind: "client", clientId: 9 },
  ] as const) {
    expect(prepareDelegationSearch({}, scope).includes(result)).toBe(false);
    expect(await captureRejection(update(result.id, { description: "denied" }, scope, context))).toBeInstanceOf(
      ClientDelegationNotFoundError,
    );
  }
  expect(audits).toHaveLength(1);
});

test("period endpoints are inclusive in both directions, including paused delegations", async () => {
  const { create, update, rows } = fixture();
  const { result } = await create(input, all, context);
  await update(result.id, { status: ClientDelegationStatus.Pause }, self, context);
  for (const [start, end] of [
    [10, 100],
    [200, 210],
    [120, 130],
    [1, 300],
  ] as const) {
    expect(
      await captureRejection(create({ ...input, startTime: new Date(start), endTime: new Date(end) }, all, context)),
    ).toBeInstanceOf(ClientDelegationConflictError);
  }
  const next = await create({ ...input, startTime: new Date(201), endTime: new Date(250) }, self, context);
  expect(await captureRejection(update(next.result.id, { startTime: new Date(200) }, all, context))).toBeInstanceOf(
    ClientDelegationConflictError,
  );
  expect(rows.get(next.result.id)?.startTime).toEqual(new Date(201));
});

test("updates ignore undefined fields, reject an empty patch and audit explicit status attempts", async () => {
  const { create, update, audits } = fixture();
  const { result } = await create(input, self, context);
  expect(await captureRejection(update(result.id, { description: undefined }, self, context))).toBeInstanceOf(
    DomainBusinessError,
  );
  expect(await captureRejection(update(result.id, { endTime: new Date(50) }, self, context))).toBeInstanceOf(
    DomainBusinessError,
  );
  const change = await update(result.id, { description: "note", endTime: undefined }, self, context);
  expect(change).toMatchObject({ changed: true, result: { description: "note", endTime: input.endTime } });
  expect(await update(result.id, { description: "note" }, self, context, { includeDetail: false })).toEqual({
    changed: false,
  });
  expect(audits).toHaveLength(2);
  const patch = { status: ClientDelegationStatus.Enable };
  expect(await update(result.id, patch, self, context, { includeDetail: false })).toEqual({ changed: false });
  expect(audits.at(-1)).toMatchObject({ action: "sso.delegation.update", details: { patch, changed: false } });
});

test("only repeating the end command is legal for an ended delegation and it frees the period", async () => {
  const { create, update, audits } = fixture();
  const { result } = await create(input, all, context);
  const end = { status: ClientDelegationStatus.Disable };
  expect(await update(result.id, end, all, context)).toMatchObject({ changed: true, result: end });
  expect(await update(result.id, end, all, context)).toMatchObject({ changed: false, result: end });
  for (const patch of [{ status: ClientDelegationStatus.Enable }, { ...end, description: null }, {}]) {
    expect(await captureRejection(update(result.id, patch, all, context))).toBeInstanceOf(ClientDelegationEndedError);
  }
  expect(audits).toHaveLength(3);
  expect(await create(input, all, context)).toMatchObject({ changed: true, result: { id: 2 } });
});
