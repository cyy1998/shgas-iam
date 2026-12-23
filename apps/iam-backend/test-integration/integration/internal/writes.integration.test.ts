import { afterEach, expect, test } from "bun:test";
import { createSystemConfigCacheInvalidation } from "@backend/directory/system-config/runtime";
import { auditLogs, employments, organizations, users } from "@backend/platform/db/schema/public";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient, seedOrganization, seedPosition } from "@backend/platform/db/testing/seed";
import { createIntegrationApiApp } from "@backend/surfaces/integration/bootstrap";
import { OrganizationType } from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import pino from "pino";
import { setSystemConfigSection } from "../../directory/system-config/fixtures";
import { integrationRedis, resetIntegrationRedisTestDatabase } from "../support/fixture-lifecycle";
import { testEnvironment } from "../support/resources.fixture";

afterEach(resetIntegrationRedisTestDatabase);

test("legacy writes persist source facts, audit and document jobs before sending the synchronous production welcome SMS", async () => {
  const pg = await createDrizzlePostgresTestHarness();
  const observed: unknown[] = [];
  const api = await createIntegrationApiApp({
    env: testEnvironment(pg.databaseUrl, {
      NODE_ENV: "production",
      IAM_INTEGRATION_API_SMS_URL: "https://sms.example.test/send",
      IAM_INTEGRATION_API_SMS_SIGNATURE_KEY: "welcome-test-key",
    }),
    logger: pino({ enabled: false }),
    smsFetch: async (url, init) => {
      const [contact] = await pg.db.select().from(users).where(eq(users.username, "contact-one"));
      const jobs = await pg.sql`SELECT data FROM pgboss.job WHERE name='user-rebuild'`;
      const audits = await pg.db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.action, "internal.purveyor_contact.register"));
      observed.push({ url, method: init.method, body: JSON.parse(String(init.body)), contact, jobs, audits });
      return new Response(null, { status: 502 });
    },
  });
  const close = integrationRedis.registerStopExecutor(api.close);
  try {
    await seedOrganization(pg.db, { orgCode: "GY", orgName: "Purveyor root", orgType: OrganizationType.Company });
    await seedPosition(pg.db, { posCode: "P001", posName: "Supplier Contact" });
    await seedClient(pg.db, { clientCode: "directory", clientSecret: "writes-test-key" });
    const write = (method: "POST" | "PUT", path: string, body: unknown) =>
      api.app.request(`/internal/${path}`, {
        method,
        headers: { apikey: "writes-test-key", "Content-Type": "application/json", Client: "forged-client" },
        body: JSON.stringify(body),
      });

    const created = await write("POST", "organizations/purveyors", { orgCode: "SUP", orgName: "Supplier" });
    expect(created.status).toBe(200);
    const updated = await write("PUT", "organizations/SUP", { orgName: "Supplier updated" });
    expect(updated.status).toBe(200);
    const [supplier] = await pg.db.select().from(organizations).where(eq(organizations.orgCode, "SUP"));
    expect(supplier?.orgName).toBe("Supplier updated");
    const orgWork =
      await pg.sql`SELECT data FROM pgboss.job WHERE name IN ('organization-expand','organization-rebuild')`;
    expect(orgWork.length).toBeGreaterThanOrEqual(2);

    const response = await write("POST", "users/purveyor/contacts", {
      orgCode: "SUP",
      username: "contact-one",
      name: "Contact One",
      mobile: "13800000001",
    });
    expect(response.status).toBe(500);
    const [contact] = await pg.db.select().from(users).where(eq(users.username, "contact-one"));
    if (!contact) throw new Error("Missing committed contact");
    expect(observed).toMatchObject([
      {
        url: "https://sms.example.test/send",
        method: "POST",
        body: {
          mobile: "13800000001",
          message: expect.stringContaining("尊敬的Contact One："),
          signature: expect.any(String),
        },
        contact: { username: "contact-one" },
        jobs: expect.arrayContaining([
          expect.objectContaining({ data: expect.objectContaining({ targetId: contact.id }) }),
        ]),
        audits: [
          {
            actorClientCode: "directory",
            targetCode: "contact-one",
            route: "/internal/users/purveyor/contacts",
            method: "POST",
            details: { existingContact: false, mobile: "138****0001" },
          },
        ],
      },
    ]);
    const assignments = await pg.db.select().from(employments).where(eq(employments.orgId, supplier!.id));
    expect(assignments).toMatchObject([{ userId: contact.id }]);
    const orgAudit = await pg.db.select().from(auditLogs).where(eq(auditLogs.action, "internal.purveyor.register"));
    expect(orgAudit).toMatchObject([{ actorClientCode: "directory", targetCode: "SUP" }]);
  } finally {
    try {
      await close();
    } finally {
      await pg.close();
    }
  }
});

test("the running Integration API uses updated purveyor placement and welcome SMS content", async () => {
  const pg = await createDrizzlePostgresTestHarness();
  try {
    const {
      clients: { redis },
    } = await integrationRedis.openScope("purveyor-config", ["redis"]);
    const messages: string[] = [];
    const api = await createIntegrationApiApp({
      env: testEnvironment(pg.databaseUrl, {
        NODE_ENV: "production",
        IAM_INTEGRATION_API_SMS_URL: "https://sms.example.test/send",
        IAM_INTEGRATION_API_SMS_SIGNATURE_KEY: "welcome-test-key",
      }),
      logger: pino({ enabled: false }),
      smsFetch: async (_url, init) => {
        const { message } = JSON.parse(String(init.body));
        messages.push(message);
        return new Response();
      },
    });
    const close = integrationRedis.registerStopExecutor(api.close);
    try {
      await seedOrganization(pg.db, { orgCode: "SUP", orgName: "Supplier" });
      const original = await seedPosition(pg.db, { posCode: "P001" });
      const updated = await seedPosition(pg.db, { posCode: "P002" });
      await seedClient(pg.db, { clientCode: "directory", clientSecret: "writes-test-key" });
      const register = (username: string, mobile: string) =>
        api.app.request("/internal/users/purveyor/contacts", {
          method: "POST",
          headers: { apikey: "writes-test-key", "Content-Type": "application/json" },
          body: JSON.stringify({ orgCode: "SUP", username, name: username, mobile }),
        });
      const configuration = createSystemConfigCacheInvalidation({ redis });

      await setSystemConfigSection(pg.db, "purveyor_registration", {
        portalUrl: "https://original.example.test/register",
        welcomeSignName: "原供应商团队",
      });
      expect((await register("contact-one", "13800000001")).status).toBe(200);
      await setSystemConfigSection(pg.db, "purveyor_registration", {
        defaultPositionCode: "P002",
        portalUrl: "https://updated.example.test/register",
        welcomeSignName: "新供应商团队",
      });
      await configuration.invalidateSection("purveyor_registration");
      expect((await register("contact-two", "13800000002")).status).toBe(200);

      const assignments = await pg.db
        .select({ username: users.username, position: employments.posId })
        .from(employments)
        .innerJoin(users, eq(employments.userId, users.id))
        .orderBy(users.username);
      expect(assignments).toEqual([
        { username: "contact-one", position: original.id },
        { username: "contact-two", position: updated.id },
      ]);
      expect(messages).toHaveLength(2);
      expect(messages[0]).toContain("https://original.example.test/register");
      expect(messages[0]).toEndWith("原供应商团队");
      expect(messages[1]).toContain("https://updated.example.test/register");
      expect(messages[1]).toEndWith("新供应商团队");
    } finally {
      await close();
    }
  } finally {
    await pg.close();
  }
});
