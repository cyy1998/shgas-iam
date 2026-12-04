import { afterEach, expect, test } from "bun:test";
import {
  auditLogs,
  employments,
  organizationDocumentOutboxEntries,
  organizations,
  userDocumentOutboxEntries,
  users,
} from "@backend/platform/db/schema/public";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient, seedOrganization, seedPosition } from "@backend/platform/db/testing/seed";
import { createIntegrationApiApp } from "@backend/surfaces/integration/bootstrap";
import { OrganizationType } from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import pino from "pino";
import { integrationRedis, resetIntegrationRedisTestDatabase } from "../support/fixture-lifecycle";
import { testEnvironment } from "../support/resources.fixture";

afterEach(resetIntegrationRedisTestDatabase);

test("legacy writes persist source facts, audit and Outbox before sending the synchronous production welcome SMS", async () => {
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
      const jobs = await pg.db.select().from(userDocumentOutboxEntries);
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
    const orgWork = await pg.db.select().from(organizationDocumentOutboxEntries);
    expect(orgWork.length).toBeGreaterThanOrEqual(2);

    const response = await write("POST", "users/purveyor/contacts", {
      orgCode: "SUP",
      username: "contact-one",
      name: "Contact One",
      mobile: "13800000001",
    });
    expect(response.status).toBe(500);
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
        jobs: expect.any(Array),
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
    const contact = await pg.db.select().from(users).where(eq(users.username, "contact-one"));
    const assignments = await pg.db.select().from(employments).where(eq(employments.orgId, supplier!.id));
    expect(assignments).toMatchObject([{ userId: contact[0]!.id }]);
    const userWork = await pg.db.select().from(userDocumentOutboxEntries);
    expect(userWork.length).toBeGreaterThanOrEqual(2);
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
