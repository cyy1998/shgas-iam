import { describe, expect, test } from "bun:test";
import net from "node:net";
import { createSystemConfigCacheInvalidation } from "@backend/directory/system-config/runtime";
import { employments, organizationClosures, organizations, roles } from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedClient,
  seedEmployment,
  seedOrganization,
  seedPosition,
  seedRoleAssignment,
  seedUser,
} from "@backend/platform/db/testing/seed";
import { readAdminResult, requestAdminMutation, requestAdminQuery } from "@backend/surfaces/admin/testing/admin-rpc";
import { CommonErrorCode, EmploymentStatus, RoleAssignmentTargetType, RoleStatus, UserType } from "@iam/contracts-core";
import { and, eq } from "drizzle-orm";
import { setSystemConfigSection } from "../../directory/system-config/fixtures";
import { createTestHrScopeResolver, grantAdminRole, useFullStackAdminHarness } from "../support/admin-harness";

describe("Admin API authentication and request-time scope", () => {
  const start = useFullStackAdminHarness();

  test("authenticates real sessions and applies the current role carrier scope over tRPC", async () => {
    const { app, db, signIn } = await start();
    const root = await seedOrganization(db, { orgCode: "hr-root" });
    const child = await seedOrganization(db, { orgCode: "hr-child", parentId: root.id });
    const other = await seedOrganization(db, { orgCode: "other-root" });
    const hr = await seedUser(db);
    const admin = await seedUser(db);
    const ordinary = await seedUser(db);
    const carrier = await grantAdminRole(db, hr.id, child.id, "iam:hr-admin");
    await grantAdminRole(db, admin.id, other.id, "iam:admin");
    const [hrHeaders, adminHeaders, ordinaryHeaders] = await Promise.all([signIn(hr), signIn(admin), signIn(ordinary)]);

    const rpc = (orgCode: string, headers: Record<string, string>) =>
      requestAdminQuery(app, "admin.organization.detail", { orgCode }, headers);

    const ready = await app.request("/ready");
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ok" });

    expect((await rpc(child.orgCode, {})).status).toBe(403);
    expect((await rpc(child.orgCode, { ...hrHeaders, Client: "other-client" })).status).toBe(403);
    expect((await rpc(child.orgCode, { Client: "iam-admin" })).status).toBe(401);
    expect((await rpc(child.orgCode, { ...hrHeaders, Cookie: "global_session=invalid" })).status).toBe(401);
    const denied = await rpc(child.orgCode, ordinaryHeaders);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { data: { serviceCode: CommonErrorCode.Forbidden } } });

    const inScope = await rpc(child.orgCode, hrHeaders);
    expect(inScope.status).toBe(200);
    expect(await inScope.json()).toMatchObject({ result: { data: { orgCode: child.orgCode } } });
    const hidden = await rpc(other.orgCode, hrHeaders);
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toMatchObject({ error: { data: { code: "NOT_FOUND" } } });
    const full = await rpc(other.orgCode, adminHeaders);
    expect(full.status).toBe(200);
    expect(await full.json()).toMatchObject({ result: { data: { orgCode: other.orgCode } } });

    const sessions = await app.request("/rpc/admin.sessionManagement.listSessions?input=%7B%7D", {
      headers: adminHeaders,
    });
    expect(sessions.status).toBe(200);
    expect(await sessions.json()).toMatchObject({ result: { data: { allowedActions: { revoke: true } } } });
    expect(
      (await app.request("/rpc/admin.sessionManagement.listSessions?input=%7B%7D", { headers: hrHeaders })).status,
    ).toBe(403);

    await db.update(employments).set({ status: EmploymentStatus.Pause }).where(eq(employments.id, carrier.id));
    expect((await rpc(child.orgCode, hrHeaders)).status).toBe(403);
  });

  test("the running Admin API honors a new generated password length", async () => {
    const { app, db, redis, signIn } = await start();
    const org = await seedOrganization(db);
    const admin = await seedUser(db);
    const target = await seedUser(db);
    await grantAdminRole(db, admin.id, org.id, "iam:admin");
    const headers = await signIn(admin);
    const configuration = createSystemConfigCacheInvalidation({ redis });
    const generate = () => requestAdminQuery(app, "admin.user.generatePassword", undefined, headers);

    await setSystemConfigSection(db, "account_policy", { generatedPasswordLength: 10 });
    const first = await generate();
    expect(first.status).toBe(200);
    expect(await readAdminResult(first)).toHaveLength(10);

    await setSystemConfigSection(db, "account_policy", { generatedPasswordLength: 16 });
    await configuration.invalidateSection("account_policy");
    const second = await generate();
    expect(second.status).toBe(200);
    expect(await readAdminResult(second)).toHaveLength(16);

    const created = await requestAdminMutation(
      app,
      "admin.user.create",
      {
        username: "dynamic-password-user",
        name: "New User",
        userType: UserType.Formal,
      },
      headers,
    );
    expect(created.status).toBe(200);
    expect(await readAdminResult(created)).toMatchObject({
      changed: true,
      result: { generatedPassword: expect.stringMatching(/^.{16}$/u) },
    });

    const reset = await requestAdminMutation(app, "admin.user.resetPassword", { username: target.username }, headers);
    expect(reset.status).toBe(200);
    expect(await readAdminResult(reset)).toMatchObject({
      changed: true,
      result: expect.stringMatching(/^.{16}$/u),
    });
  });

  test("each HR request runs one auth hydration and one HR scope query, honors iam:admin priority, and fails closed across requests", async () => {
    let executedSql: string[] = [];
    const { app, db, signIn } = await start({
      wrapDatabaseUrl: async (databaseUrl) => {
        const parsed = new URL(databaseUrl);
        const upstreamHost = parsed.hostname;
        const upstreamPort = Number(parsed.port || "5432");
        const sockets = new Set<net.Socket>();
        const server = net.createServer((client) => {
          sockets.add(client);
          const upstream = net.createConnection({ host: upstreamHost, port: upstreamPort });
          sockets.add(upstream);
          let startupDone = false;
          let buf = Buffer.alloc(0);
          const statements = new Map<string, string>();
          const portals = new Map<string, string>();
          client.on("data", (chunk: Buffer) => {
            upstream.write(chunk);
            buf = Buffer.concat([buf, chunk]);
            if (!startupDone) {
              if (buf.length < 4) return;
              const len = buf.readInt32BE(0);
              if (buf.length < len) return;
              if (len === 8 && buf.readInt32BE(4) === 80877103) {
                buf = buf.subarray(8);
                return;
              }
              buf = buf.subarray(len);
              startupDone = true;
            }
            while (buf.length >= 5) {
              const firstByte = buf[0];
              if (firstByte === undefined) break;
              const type = String.fromCharCode(firstByte);
              const len = buf.readInt32BE(1);
              if (buf.length < 1 + len) break;
              const body = buf.subarray(5, 1 + len);
              buf = buf.subarray(1 + len);
              if (type === "Q") {
                const end = body.indexOf(0);
                executedSql.push(body.subarray(0, end === -1 ? body.length : end).toString("utf8"));
              } else if (type === "P") {
                const z1 = body.indexOf(0);
                const z2 = body.indexOf(0, z1 + 1);
                if (z1 !== -1 && z2 !== -1) {
                  statements.set(body.subarray(0, z1).toString("utf8"), body.subarray(z1 + 1, z2).toString("utf8"));
                }
              } else if (type === "B") {
                const z1 = body.indexOf(0);
                const z2 = body.indexOf(0, z1 + 1);
                if (z1 !== -1 && z2 !== -1) {
                  portals.set(body.subarray(0, z1).toString("utf8"), body.subarray(z1 + 1, z2).toString("utf8"));
                }
              } else if (type === "E") {
                const z1 = body.indexOf(0);
                const portal = body.subarray(0, z1 === -1 ? body.length : z1).toString("utf8");
                const stmt = portals.get(portal) ?? "";
                const query = statements.get(stmt);
                if (query) executedSql.push(query);
              }
            }
          });
          upstream.on("data", (chunk: Buffer) => client.write(chunk));
          const teardown = () => {
            client.destroy();
            upstream.destroy();
          };
          client.on("close", () => {
            sockets.delete(client);
            upstream.destroy();
          });
          upstream.on("close", () => {
            sockets.delete(upstream);
            client.destroy();
          });
          client.on("error", teardown);
          upstream.on("error", teardown);
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected TCP proxy address");
        parsed.hostname = "127.0.0.1";
        parsed.port = String(address.port);
        return {
          url: parsed.toString(),
          close: async () => {
            for (const s of sockets) s.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
          },
        };
      },
    });

    const root = await seedOrganization(db, { orgCode: "reg-root" });
    const child = await seedOrganization(db, { orgCode: "reg-child", parentId: root.id });
    const otherRoot = await seedOrganization(db, { orgCode: "reg-other" });
    const hr = await seedUser(db, { username: "reg-hr-user" });
    const dualAdmin = await seedUser(db, { username: "reg-dual-admin" });
    const hrCarrier = await grantAdminRole(db, hr.id, child.id, "iam:hr-admin");
    await grantAdminRole(db, dualAdmin.id, child.id, "iam:hr-admin");
    await grantAdminRole(db, dualAdmin.id, otherRoot.id, "iam:admin");
    const [hrHeaders, dualHeaders] = await Promise.all([signIn(hr), signIn(dualAdmin)]);

    // Warm up Subject Access Redis cache.
    expect((await requestAdminQuery(app, "admin.authorization.capabilitySummary", {}, hrHeaders)).status).toBe(200);
    expect((await requestAdminQuery(app, "admin.authorization.capabilitySummary", {}, dualHeaders)).status).toBe(200);

    const record = async (fn: () => Promise<Response> | Response) => {
      executedSql = [];
      const res = await fn();
      return { res, sql: [...executedSql] };
    };
    const countMatching = (queries: readonly string[], pattern: RegExp) =>
      queries.filter((query) => pattern.test(query)).length;

    const capHr = await record(() => requestAdminQuery(app, "admin.authorization.capabilitySummary", {}, hrHeaders));
    expect(capHr.res.status).toBe(200);
    expect(countMatching(capHr.sql, /from "user" left join "employment"/iu)).toBe(1);
    expect(countMatching(capHr.sql, /with recursive target_employments as materialized/iu)).toBe(1);
    expect(countMatching(capHr.sql, /with carrier_roots as materialized/iu)).toBe(1);
    expect(countMatching(capHr.sql, /from "user_session"/iu)).toBe(1);
    expect(capHr.sql).toHaveLength(4);

    const orgDetailHr = await record(() =>
      requestAdminQuery(app, "admin.organization.detail", { orgCode: child.orgCode }, hrHeaders),
    );
    expect(orgDetailHr.res.status).toBe(200);
    expect(countMatching(orgDetailHr.sql, /from "user" left join "employment"/iu)).toBe(1);
    expect(countMatching(orgDetailHr.sql, /with recursive target_employments as materialized/iu)).toBe(1);
    expect(countMatching(orgDetailHr.sql, /with carrier_roots as materialized/iu)).toBe(1);

    const dualDetail = await record(() =>
      requestAdminQuery(app, "admin.organization.detail", { orgCode: otherRoot.orgCode }, dualHeaders),
    );
    expect(dualDetail.res.status).toBe(200);
    expect(countMatching(dualDetail.sql, /with carrier_roots as materialized/iu)).toBe(0);

    const batch = (orgCode: string, headers: Record<string, string>) => {
      const query = new URLSearchParams({ batch: "1", input: JSON.stringify({ 0: {}, 1: { orgCode } }) });
      return app.request(`/rpc/admin.authorization.capabilitySummary,admin.organization.detail?${query}`, { headers });
    };
    const batchedHr = await record(() => batch(child.orgCode, hrHeaders));
    expect(batchedHr.res.status).toBe(200);
    expect(await batchedHr.res.json()).toMatchObject([
      {
        result: {
          data: { visibleModules: ["user", "organization", "organizationResponsibility", "position", "employment"] },
        },
      },
      { result: { data: { orgCode: child.orgCode } } },
    ]);
    expect(countMatching(batchedHr.sql, /from "user" left join "employment"/iu)).toBe(1);
    expect(countMatching(batchedHr.sql, /with recursive target_employments as materialized/iu)).toBe(1);
    expect(countMatching(batchedHr.sql, /with carrier_roots as materialized/iu)).toBe(1);

    const batchedFullAdmin = await record(() => batch(otherRoot.orgCode, dualHeaders));
    expect(batchedFullAdmin.res.status).toBe(200);
    expect(await batchedFullAdmin.res.json()).toMatchObject([
      { result: { data: { visibleModules: expect.arrayContaining(["audit"]) } } },
      { result: { data: { orgCode: otherRoot.orgCode } } },
    ]);
    expect(countMatching(batchedFullAdmin.sql, /with carrier_roots as materialized/iu)).toBe(0);

    // Full-admin role on a soft-deleted carrier org or missing depth-0 self-closure must NOT grant iam:admin.
    const fragileOrg = await seedOrganization(db, { orgCode: "reg-fragile" });
    const fragileAdmin = await seedUser(db, { username: "reg-fragile-admin" });
    await grantAdminRole(db, fragileAdmin.id, fragileOrg.id, "iam:admin");
    const fragileHeaders = await signIn(fragileAdmin);
    expect((await requestAdminQuery(app, "admin.systemConfig.list", {}, fragileHeaders)).status).toBe(200);
    await db
      .delete(organizationClosures)
      .where(
        and(eq(organizationClosures.ancestorId, fragileOrg.id), eq(organizationClosures.descendantId, fragileOrg.id)),
      );
    expect((await requestAdminQuery(app, "admin.systemConfig.list", {}, fragileHeaders)).status).toBe(403);
    await db.insert(organizationClosures).values({ ancestorId: fragileOrg.id, descendantId: fragileOrg.id, depth: 0 });
    expect((await requestAdminQuery(app, "admin.systemConfig.list", {}, fragileHeaders)).status).toBe(200);
    await db.update(organizations).set({ isDelete: true }).where(eq(organizations.id, fragileOrg.id));
    expect((await requestAdminQuery(app, "admin.systemConfig.list", {}, fragileHeaders)).status).toBe(403);

    // Non-root HR carrier missing ONLY its depth-0 self-closure (root->carrier intact) must fail closed.
    await db
      .delete(organizationClosures)
      .where(and(eq(organizationClosures.ancestorId, child.id), eq(organizationClosures.descendantId, child.id)));
    expect(
      (await requestAdminQuery(app, "admin.organization.detail", { orgCode: child.orgCode }, hrHeaders)).status,
    ).toBe(403);
    await db.insert(organizationClosures).values({ ancestorId: child.id, descendantId: child.id, depth: 0 });
    expect(
      (await requestAdminQuery(app, "admin.organization.detail", { orgCode: child.orgCode }, hrHeaders)).status,
    ).toBe(200);

    // Multi-root corruption on carrier must fail closed immediately on the next request.
    await db.insert(organizationClosures).values({ ancestorId: otherRoot.id, descendantId: child.id, depth: 1 });
    expect(
      (await requestAdminQuery(app, "admin.organization.detail", { orgCode: child.orgCode }, hrHeaders)).status,
    ).toBe(403);
    await db
      .delete(organizationClosures)
      .where(and(eq(organizationClosures.ancestorId, otherRoot.id), eq(organizationClosures.descendantId, child.id)));
    expect(
      (await requestAdminQuery(app, "admin.organization.detail", { orgCode: child.orgCode }, hrHeaders)).status,
    ).toBe(200);

    // Soft-deleted carrier organization must fail closed immediately on the next request.
    await db.update(organizations).set({ isDelete: true }).where(eq(organizations.id, child.id));
    expect(
      (await requestAdminQuery(app, "admin.organization.detail", { orgCode: root.orgCode }, hrHeaders)).status,
    ).toBe(403);
    await db.update(organizations).set({ isDelete: false }).where(eq(organizations.id, child.id));
    expect(
      (await requestAdminQuery(app, "admin.organization.detail", { orgCode: root.orgCode }, hrHeaders)).status,
    ).toBe(200);

    // Revoking the role assignment must fail closed immediately on the next request.
    await db
      .delete(roleAssignments)
      .where(
        and(
          eq(roleAssignments.targetType, RoleAssignmentTargetType.Employment),
          eq(roleAssignments.targetId, hrCarrier.id),
        ),
      );
    expect(
      (await requestAdminQuery(app, "admin.organization.detail", { orgCode: child.orgCode }, hrHeaders)).status,
    ).toBe(403);
    const revokedBatch = await batch(child.orgCode, hrHeaders);
    expect(revokedBatch.status).toBe(403);
    expect(await revokedBatch.json()).toMatchObject([
      { error: { data: { code: "FORBIDDEN" } } },
      { error: { data: { code: "FORBIDDEN" } } },
    ]);
  });
});

test("the HR resolver unions role carriers and fails closed for a broken carrier", async () => {
  const { db, close } = await createDrizzlePostgresTestHarness();
  try {
    const [rootA, rootB, rootC, unrelated] = await Promise.all([
      seedOrganization(db),
      seedOrganization(db),
      seedOrganization(db),
      seedOrganization(db),
    ]);
    const employee = await seedUser(db);
    const branch = await seedOrganization(db, { parentId: rootA.id });
    const leaf = await seedOrganization(db, { parentId: branch.id });
    const carrier = await grantAdminRole(db, employee.id, leaf.id, "iam:hr-admin");
    const role = await db.query.roles.findFirst({ where: { roleCode: "iam:hr-admin" } });
    if (!role) throw new Error("Missing HR role");

    for (const root of [rootB, rootC, unrelated]) {
      const position = await seedPosition(db);
      await seedEmployment(db, {
        userId: employee.id,
        orgId: root.id,
        posId: position.id,
        status: EmploymentStatus.Enable,
      });
      if (root === rootB)
        await seedRoleAssignment(db, {
          roleId: role.id,
          targetType: RoleAssignmentTargetType.Position,
          targetId: position.id,
        });
      if (root === rootC)
        await seedRoleAssignment(db, {
          roleId: role.id,
          targetType: RoleAssignmentTargetType.Organization,
          targetId: root.id,
          includeDescendants: true,
        });
    }
    const resolver = createTestHrScopeResolver(db);
    await db.update(employments).set({ endTime: "2001-01-01" }).where(eq(employments.id, carrier.id));
    const initial = await resolver.resolveForActor(employee.id);
    expect(initial?.rootOrganizationIds).toEqual([rootA.id, rootB.id, rootC.id].sort((a, b) => a - b));
    expect(initial?.organizationIds).toEqual([rootA.id, rootB.id, rootC.id, branch.id, leaf.id].sort((a, b) => a - b));

    await db.update(employments).set({ status: EmploymentStatus.Pending }).where(eq(employments.id, carrier.id));
    expect((await resolver.resolveForActor(employee.id))?.rootOrganizationIds).toEqual(
      [rootB.id, rootC.id].sort((a, b) => a - b),
    );
    await db.update(employments).set({ status: EmploymentStatus.Enable }).where(eq(employments.id, carrier.id));

    const otherClient = await seedClient(db);
    await db.update(roles).set({ clientId: otherClient.id }).where(eq(roles.id, role.id));
    expect(await resolver.resolveForActor(employee.id)).toBeNull();
    await db.update(roles).set({ clientId: role.clientId }).where(eq(roles.id, role.id));
    await db.update(roles).set({ status: RoleStatus.Disable }).where(eq(roles.id, role.id));
    expect(await resolver.resolveForActor(employee.id)).toBeNull();
    await db.update(roles).set({ status: RoleStatus.Enable }).where(eq(roles.id, role.id));

    await db.update(organizations).set({ isDelete: true }).where(eq(organizations.id, leaf.id));
    expect(await resolver.resolveForActor(employee.id)).toBeNull();
    await db.update(organizations).set({ isDelete: false }).where(eq(organizations.id, leaf.id));
    await db.insert(organizationClosures).values({ ancestorId: unrelated.id, descendantId: leaf.id, depth: 1 });
    expect(await resolver.resolveForActor(employee.id)).toBeNull();
    await db
      .delete(organizationClosures)
      .where(and(eq(organizationClosures.ancestorId, unrelated.id), eq(organizationClosures.descendantId, leaf.id)));
    await db.update(organizations).set({ isDelete: true }).where(eq(organizations.id, rootA.id));
    expect(await resolver.resolveForActor(employee.id)).toBeNull();
    await db.update(organizations).set({ isDelete: false }).where(eq(organizations.id, rootA.id));
    await db.delete(organizationClosures).where(eq(organizationClosures.descendantId, leaf.id));
    expect(await resolver.resolveForActor(employee.id)).toBeNull();
  } finally {
    await close();
  }
});
