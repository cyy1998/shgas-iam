import { describe, expect, test } from "bun:test";
import { createAdminAuditService, createAuditRepository } from "@backend/directory/admin/audit";
import { createDelegationService } from "@backend/directory/delegation";
import { clients, organizations, users } from "@backend/platform/db/schema/public";
import { seedClient, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedOrganization, seedUser } from "@backend/platform/db/testing/seed";
import type { AdminBindings } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { createDelegationAdapter } from "@backend/surfaces/admin/routes/admin/delegation/delegation.adapter";
import { AdminDelegationVoSchema } from "@backend/surfaces/admin/routes/admin/delegation/delegation.schema";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import {
  mountAdminRpc,
  readAdminResult,
  requestAdminMutation,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import { ClientStatus, OrganizationStatus, OrganizationType, UserStatus } from "@iam/contracts-core";
import { Hono } from "hono";
import { z } from "zod";

const getPg = useDrizzlePostgresTestHarness();

function app(roles = ["iam:admin"]) {
  const service = createDelegationService({
    db: getPg().db,
    recordAudit: async (tx, event) =>
      createAdminAuditService({ auditRepository: createAuditRepository(tx) }).recordAuditLog(event),
  });
  const adapter = createDelegationAdapter({ delegationService: service });
  const router = new Hono<AdminBindings>();
  addTestAdminAuthorizationMiddleware(router, { roles });
  mountAdminRpc(router, { delegation: adapter.delegationAdminRouter });
  return router;
}

async function seed() {
  await Promise.all(
    [
      { username: "alice", name: "Alice", password: "synthetic" },
      { username: "bob", name: "Bob", password: "synthetic" },
    ].map((values) => seedUser(getPg().db, values)),
  );
  const client = await seedClient(getPg().db, {
    clientCode: "expense",
    clientName: "报销",
    clientSecret: "secret-not-public",
    extAttributes: {},
  });
  const organization = await seedOrganization(getPg().db, {
    orgCode: "ROOT",
    orgName: "总部",
    orgType: OrganizationType.Company,
  });
  return {
    delegatorUsername: "alice",
    delegateeUsername: "bob",
    clientId: client.id,
    orgCode: organization.orgCode,
    startTime: "2026-10-01T00:00:00Z",
    endTime: "2026-11-01T00:00:00Z",
    description: "代办",
  };
}

describe("Admin Client delegation public requests", () => {
  test("HR cannot read, create, mutate or enumerate selectors, even with malformed input", async () => {
    const router = app(["iam:hr-admin"]);
    const invalid = { privilegeCodes: ["legacy"] };
    for (const procedure of ["search", "selectUsers", "selectClients", "selectOrganizations"]) {
      expect((await requestAdminQuery(router, `admin.delegation.${procedure}`, invalid)).status).toBe(403);
    }
    expect((await requestAdminMutation(router, "admin.delegation.create", invalid)).status).toBe(403);
    expect((await requestAdminMutation(router, "admin.delegation.update", { id: 999, data: {} })).status).toBe(403);
  });
  test("full administrator creates and finds a safe global delegation", async () => {
    const input = await seed();
    const router = app();
    const created = await requestAdminMutation(router, "admin.delegation.create", input);
    expect(created.status).toBe(200);
    const createdBody = z
      .object({ changed: z.boolean(), result: AdminDelegationVoSchema })
      .parse(await readAdminResult(created));
    expect(createdBody).toMatchObject({
      changed: true,
      result: {
        delegatorUsername: "alice",
        client: { clientCode: "expense" },
        allowedActions: { edit: { allowed: true } },
      },
    });
    const response = await requestAdminQuery(router, "admin.delegation.search", { clientIds: [input.clientId] });
    expect(response.status).toBe(200);
    const body = z.array(AdminDelegationVoSchema).parse(await readAdminResult(response));
    expect(body).toHaveLength(1);
    expect(body[0]?.delegateeUsername).toBe("bob");
    expect(JSON.stringify(body)).not.toMatch(/secret-not-public|synthetic|password|clientSecret/);
    const audit = await createAdminAuditService({
      auditRepository: createAuditRepository(getPg().db),
    }).searchAuditLogsForAdmin({ pageNum: 1, pageSize: 20, conditions: { actions: ["admin.delegation.create"] } });
    expect(audit.result).toMatchObject([
      { actorType: "admin", actorUsername: "admin", sourceApp: "iam-admin", targetId: createdBody.result.id },
    ]);
  });

  test("updates a delegation created over tRPC and rejects immutable binding changes", async () => {
    const input = await seed();
    const router = app();
    const created = await requestAdminMutation(router, "admin.delegation.create", input);
    const { result } = z.object({ result: AdminDelegationVoSchema }).parse(await readAdminResult(created));
    const update = (data: unknown) => requestAdminMutation(router, "admin.delegation.update", { id: result.id, data });
    const forged = await update({ clientId: 900 });
    expect(forged.status).toBe(400);
    const paused = await update({ status: 2 });
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({
      result: {
        data: {
          changed: true,
          result: null,
        },
      },
    });
    const pausedRows = await requestAdminQuery(router, "admin.delegation.search", { statuses: [2] });
    expect(await readAdminResult(pausedRows)).toMatchObject([
      { status: 2, allowedActions: { pause: { allowed: false }, resume: { allowed: true } } },
    ]);
  });

  test("selectors omit unavailable objects and tRPC rejects retired input fields", async () => {
    const input = await seed();
    const router = app();
    await seedClient(getPg().db, {
      clientCode: "paused",
      clientName: "暂停应用",
      clientSecret: "private",
      status: ClientStatus.Maintenance,
      extAttributes: {},
    });
    expect(
      (await requestAdminMutation(router, "admin.delegation.create", { ...input, privilegeCodes: ["legacy"] })).status,
    ).toBe(400);
    const selected = await requestAdminQuery(router, "admin.delegation.selectClients", { purpose: "create" });
    const selection = await readAdminResult(selected);
    expect(selection).toMatchObject([{ id: input.clientId, clientCode: "expense", clientName: "报销" }]);
    expect(JSON.stringify(selection)).not.toMatch(/paused|private|secret|isDelete|status/);
  });

  test.each(["inactive", "deleted"])(
    "historical filters include %s references while creation stays restricted",
    async (variant) => {
      const input = await seed();
      const router = app();
      const created = await requestAdminMutation(router, "admin.delegation.create", input);
      const { result } = z.object({ result: AdminDelegationVoSchema }).parse(await readAdminResult(created));
      await requestAdminMutation(router, "admin.delegation.update", { id: result.id, data: { status: 3 } });
      const unavailable = variant === "deleted";
      await getPg().db.update(users).set({ status: UserStatus.Disable, isDelete: unavailable });
      await getPg().db.update(clients).set({ status: ClientStatus.Disable, isDelete: unavailable });
      await getPg().db.update(organizations).set({ status: OrganizationStatus.Disable, isDelete: unavailable });
      for (const [kind, expected] of [
        [
          "selectUsers",
          [
            { id: result.delegatorUserId, username: "alice", name: "Alice" },
            { id: result.delegateeUserId, username: "bob", name: "Bob" },
          ],
        ],
        ["selectClients", [{ id: input.clientId, clientCode: "expense", clientName: "报销" }]],
        ["selectOrganizations", [{ id: result.organizationScopeId, orgCode: "ROOT", orgName: "总部" }]],
      ] as const) {
        const filters = await requestAdminQuery(router, `admin.delegation.${kind}`, { purpose: "filter" });
        expect(filters.status).toBe(200);
        expect(await readAdminResult(filters)).toMatchObject(expected);
        const creation = await requestAdminQuery(router, `admin.delegation.${kind}`, { purpose: "create" });
        expect(await readAdminResult(creation)).toMatchObject([]);
      }
      const history = await requestAdminQuery(router, "admin.delegation.search", {
        delegatorUsernames: ["alice"],
        delegateeUsernames: ["bob"],
        clientIds: [input.clientId],
        orgCodes: ["ROOT"],
        statuses: [3],
      });
      expect(await readAdminResult(history)).toMatchObject([{ id: result.id }]);
      expect((await requestAdminMutation(router, "admin.delegation.create", input)).status).toBe(400);
    },
  );
});
