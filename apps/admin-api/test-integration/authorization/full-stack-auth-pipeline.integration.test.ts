import { describe, expect, test } from "bun:test";
import { ApiErrorCode, EmploymentStatus } from "@iam/contracts";
import { employments } from "@iam/db/schema";
import { seedOrganization, seedUser } from "@iam/db/testing/seed";
import { eq } from "drizzle-orm";
import { grantAdminRole, useFullStackAdminHarness } from "../support/admin-harness";

describe("Admin API authentication and request-time scope", () => {
  const start = useFullStackAdminHarness();

  test("authenticates real sessions and applies the current role carrier scope on both routes", async () => {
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

    function rpc(orgCode: string, headers: Record<string, string>) {
      const input = new URLSearchParams({ input: JSON.stringify({ orgCode }) });
      return app.request(`/rpc/admin.organization.detail?${input}`, { headers });
    }

    expect((await rpc(child.orgCode, {})).status).toBe(403);
    expect((await rpc(child.orgCode, { Client: "iam-admin" })).status).toBe(401);
    expect((await rpc(child.orgCode, { ...hrHeaders, Cookie: "global_session=invalid" })).status).toBe(401);
    const denied = await rpc(child.orgCode, ordinaryHeaders);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { data: { serviceCode: ApiErrorCode.Forbidden } } });

    const inScope = await rpc(child.orgCode, hrHeaders);
    expect(inScope.status).toBe(200);
    expect(await inScope.json()).toMatchObject({ result: { data: { orgCode: child.orgCode } } });
    const hidden = await rpc(other.orgCode, hrHeaders);
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toMatchObject({ error: { data: { code: "NOT_FOUND" } } });
    const full = await rpc(other.orgCode, adminHeaders);
    expect(full.status).toBe(200);
    expect(await full.json()).toMatchObject({ result: { data: { orgCode: other.orgCode } } });

    expect((await app.request(`/admin/organizations/${child.orgCode}`, { headers: hrHeaders })).status).toBe(200);
    expect((await app.request(`/admin/organizations/${other.orgCode}`, { headers: hrHeaders })).status).toBe(404);

    await db.update(employments).set({ status: EmploymentStatus.Pause }).where(eq(employments.id, carrier.id));
    expect((await rpc(child.orgCode, hrHeaders)).status).toBe(403);
    expect((await app.request(`/admin/organizations/${child.orgCode}`, { headers: hrHeaders })).status).toBe(403);
  });
});
