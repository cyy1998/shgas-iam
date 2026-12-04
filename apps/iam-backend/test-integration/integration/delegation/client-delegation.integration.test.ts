import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createDelegationService } from "@backend/directory/delegation";
import { type GenericClientRuntimeDto, toGenericClientRuntimeDto } from "@backend/directory/domain/client";
import type { DbClient } from "@backend/platform/db";
import { createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import {
  auditLogs,
  clientDelegations,
  clients,
  organizationClosures,
  organizations,
  userDocumentRebuildStates,
  users,
} from "@backend/platform/db/schema/public";
import type { DrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient, seedOrganization, seedOrgTree, seedUser } from "@backend/platform/db/testing/seed";
import createApp from "@backend/platform/http/core/create-app";
import { createInternalAuthenticationHandler } from "@backend/surfaces/integration/middlewares/internal-client-authentication";
import { createInternalMiddlewares } from "@backend/surfaces/integration/routes/internal/_middleware";
import { createDelegationHandlers } from "@backend/surfaces/integration/routes/internal/delegation/delegation.handlers";
import { createDelegationRoute } from "@backend/surfaces/integration/routes/internal/delegation/delegation.index";
import { createClientDelegationResolutionRepository } from "@backend/surfaces/integration/services/delegation/client-delegation-resolution.repository";
import appConfig from "@backend/surfaces/integration/testing/internal-http.config";
import { createResolveClientDelegationsUseCase } from "@backend/surfaces/integration/use-cases/internal/resolve-client-delegations/resolve-client-delegations.use-case";
import {
  OrganizationStatus,
  OrganizationType,
  ClientDelegationStatus as Status,
  UserStatus,
} from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import pino from "pino";

const startTime = new Date("2026-08-24T08:00:00Z");
const observedAt = new Date("2026-08-25T08:00:00Z");
const endTime = new Date("2026-08-26T08:00:00Z");

let harness: DrizzlePostgresTestHarness;
let app: ReturnType<typeof createAppForDelegation>;
beforeAll(async () => {
  harness = await createDrizzlePostgresTestHarness();
  app = createAppForDelegation(harness.db);
});
afterAll(async () => {
  await harness?.close();
});
beforeEach(async () => {
  await harness.reset();
  for (const username of ["alice", "bob", "carol", "dave"]) {
    await seedUser(harness.db, { username });
  }
  for (const clientCode of ["one", "two"]) {
    await seedClient(harness.db, { clientCode, clientSecret: clientCode });
  }
  await seedOrgTree(harness.db, {
    orgCode: "ROOT",
    orgType: OrganizationType.Company,
    children: [{ orgCode: "LEFT" }, { orgCode: "RIGHT" }],
  });
});
function service(db: DbClient) {
  return createDelegationService({
    db,
    recordAudit: async (tx, event) =>
      createAuditLogWriter({ sourceApp: "iam", auditRepository: createAuditRepository(tx) }).recordAuditLog(event),
  });
}
function input(overrides: Record<string, unknown> = {}) {
  return { delegatorUsername: "alice", delegateeUsername: "bob", orgCode: "LEFT", startTime, endTime, ...overrides };
}
function createAppForDelegation(db: DbClient) {
  const handlers = createDelegationHandlers({
    delegationService: service(db),
    resolveClientDelegations: createResolveClientDelegationsUseCase({
      clock: { nowDate: () => observedAt },
      resolution: createClientDelegationResolutionRepository(db),
    }),
  });
  return createApp(appConfig, {
    env: { NODE_ENV: "test" },
    logger: pino({ enabled: false }),
    routes: { "./src/routes/internal/delegation/delegation.index.ts": { default: createDelegationRoute(handlers) } },
    middlewares: {
      "./src/routes/internal/_middleware.ts": {
        default: createInternalMiddlewares({
          internalAuthenticationHandler: createInternalAuthenticationHandler<GenericClientRuntimeDto>({
            getClientBySecret: async (secret) =>
              (await harness.db.select().from(clients).where(eq(clients.clientSecret, secret))).map(
                toGenericClientRuntimeDto,
              )[0] ?? null,
          }),
        }),
      },
    },
  });
}
async function request(path: string, body: unknown, options: { client?: string; method?: string } = {}) {
  const response = await app.request(`/internal/delegations${path}`, {
    method: options.method ?? "POST",
    headers: { apikey: options.client ?? "one", Client: "forged", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function resolve(usernames = ["alice"], orgCode = "LEFT", client = "one") {
  return request("/resolve", { usernames, orgCode }, { client });
}
async function seed(overrides: Partial<typeof clientDelegations.$inferInsert> = {}) {
  return (
    await harness.db
      .insert(clientDelegations)
      .values({
        delegatorUserId: 1,
        delegateeUserId: 2,
        clientId: 1,
        organizationScopeId: 2,
        startTime,
        endTime,
        ...overrides,
      })
      .returning()
  )[0]!;
}

test("Internal creates Client-bound details, isolates searches and IDs, and audits the authenticated actor", async () => {
  const first = await request("/", input());
  expect(first.status).toBe(200);
  expect(first.body.data).toMatchObject({
    clientId: 1,
    client: { clientCode: "one" },
    delegatorUsername: "alice",
    delegateeUsername: "bob",
  });
  const overlapping = await request("/", input({ orgCode: "ROOT" }));
  expect(overlapping).toMatchObject({ status: 409, body: { code: "CLIENT_DELEGATION.CONFLICT" } });
  const second = await request("/", input({ delegateeUsername: "carol" }), { client: "two" });
  expect(second.status).toBe(200);
  const search = await request("/search", {});
  expect(search.body.data.map((row: { id: number }) => row.id)).toEqual([first.body.data.id]);
  const cross = await request(`/${second.body.data.id}`, { status: Status.Disable }, { method: "PATCH" });
  expect(cross.status).toBe(404);
  expect((await resolve()).body.data).toEqual([{ username: "alice", delegateeUsername: "bob" }]);
  expect((await resolve(["alice"], "LEFT", "two")).body.data).toEqual([
    { username: "alice", delegateeUsername: "carol" },
  ]);
  const audit = await harness.db.select().from(auditLogs);
  expect(audit.map((row) => row.actorClientCode)).toEqual(["one", "two"]);
  const dirty = await harness.db.select().from(userDocumentRebuildStates);
  expect(dirty).toEqual([]);
  expect(JSON.stringify(first.body.data)).not.toContain("clientSecret");
  const path = `/${first.body.data.id}`;
  const ended = await request(path, { status: Status.Disable }, { method: "PATCH" });
  expect(ended).toMatchObject({ status: 200, body: { data: true } });
  const reopen = await request(path, { status: Status.Enable }, { method: "PATCH" });
  expect(reopen).toMatchObject({ status: 409, body: { code: "CLIENT_DELEGATION.ENDED" } });
  expect((await request(path, { clientId: 2 }, { method: "PATCH" })).status).toBe(422);
});

test("every Internal input rejects obsolete privilege fields and caller-selected Clients", async () => {
  for (const [path, payload] of [
    ["/", { ...input(), privilegeCodes: ["read"] }],
    ["/", { ...input(), clientId: 2 }],
    ["/search", { privCodes: ["read"] }],
    ["/search", { clientIds: [2] }],
    ["/resolve", { usernames: ["alice"], orgCode: "LEFT", privilegeCode: "read" }],
  ]) {
    const result = await request(path as string, payload);
    expect(result.status).toBe(422);
  }
});

test("creation requires enabled references and rejects self-delegation and invalid periods", async () => {
  for (const overrides of [{ delegateeUsername: "alice" }, { endTime: startTime }]) {
    expect((await request("/", input(overrides))).status).toBe(400);
  }
  await harness.db.update(users).set({ status: UserStatus.Pause }).where(eq(users.username, "bob"));
  expect((await request("/", input())).status).toBe(400);
});

test("a selected descendant does not cover its ancestor or siblings, and a disabled Client cannot authenticate", async () => {
  await seed();
  expect((await resolve(["alice"], "ROOT")).body.data[0].delegateeUsername).toBeNull();
  expect((await resolve(["alice"], "RIGHT")).body.data[0].delegateeUsername).toBeNull();
  await harness.db.update(clients).set({ status: 3 }).where(eq(clients.id, 1));
  expect((await resolve()).status).toBe(401);
});

test("resolution follows current descendants, closed endpoints and direct cycles at one instant", async () => {
  await seed({ organizationScopeId: 1, startTime: observedAt });
  await seed({ delegatorUserId: 2, delegateeUserId: 1, organizationScopeId: 1, endTime: observedAt });
  await seedOrganization(harness.db, { orgCode: "NEW", orgName: "New", parentId: 1 });
  const result = await resolve(["dave", "bob", "alice"], "NEW");
  expect(result.body.data).toEqual([
    { username: "dave", delegateeUsername: null },
    { username: "bob", delegateeUsername: "alice" },
    { username: "alice", delegateeUsername: "bob" },
  ]);
});

test("resolution recognizes exact inactive identifiers without granting access", async () => {
  await seed();
  await harness.db.update(users).set({ status: UserStatus.Disable }).where(eq(users.id, 2));
  await harness.db.update(users).set({ status: UserStatus.Pause }).where(eq(users.id, 1));
  await harness.db.update(organizations).set({ status: OrganizationStatus.Disable }).where(eq(organizations.id, 2));
  expect((await resolve()).body.data[0].delegateeUsername).toBe("bob");
  const missing = await resolve([" alice", "missing"], "left");
  expect(missing.status).toBe(404);
  expect(missing.body.data).toEqual({ usernames: [" alice", "missing"], orgCodes: ["left"] });
});

test.each([
  "duplicate-same",
  "duplicate-different",
  "self",
  "missing-user",
  "deleted-user",
  "missing-org",
  "deleted-org",
])("integrity failure %s rejects the whole batch", async (variant) => {
  const first = await seed();
  if (variant.startsWith("duplicate")) await seed({ delegateeUserId: variant === "duplicate-same" ? 2 : 3 });
  if (variant === "self")
    await harness.db.update(clientDelegations).set({ delegateeUserId: 1 }).where(eq(clientDelegations.id, first.id));
  if (variant === "missing-user")
    await harness.db.update(clientDelegations).set({ delegateeUserId: 9999 }).where(eq(clientDelegations.id, first.id));
  if (variant === "deleted-user") await harness.db.update(users).set({ isDelete: true }).where(eq(users.id, 2));
  if (variant === "missing-org" || variant === "deleted-org") {
    await harness.db
      .update(clientDelegations)
      .set({ organizationScopeId: 9 })
      .where(eq(clientDelegations.id, first.id));
    await harness.db.insert(organizationClosures).values({ ancestorId: 9, descendantId: 2, depth: 1 });
    if (variant === "deleted-org") {
      await seedOrganization(harness.db, { id: 9, orgCode: "DELETED", orgName: "Deleted", isDelete: true });
    }
  }
  const result = await resolve(["alice", "dave"]);
  expect(result.status).toBe(503);
  expect(result.body.data).toBeNull();
});
