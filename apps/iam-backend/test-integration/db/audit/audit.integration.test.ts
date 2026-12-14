import { afterAll, beforeAll, expect, test } from "bun:test";
import { createAuditRepository } from "@backend/platform/db/audit";
import { auditLogs } from "@backend/platform/db/schema/public";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createAuditLogWriter } from "@backend/platform/runtime/audit";
import { eq } from "drizzle-orm";

let postgres: Awaited<ReturnType<typeof createDrizzlePostgresTestHarness>>;

beforeAll(async () => {
  postgres = await createDrizzlePostgresTestHarness();
});

afterAll(async () => {
  await postgres?.close();
});

test("persists a normalized, redacted audit event from a transaction", async () => {
  const requestId = "audit-record-test";
  const eventTime = new Date("2026-11-01T12:00:00Z");
  await postgres.db.transaction(async (tx) => {
    const writer = createAuditLogWriter({ auditRepository: createAuditRepository(tx), sourceApp: "sso-api" });
    await writer.recordAuditLog({
      action: "auth.login.local",
      outcome: "success",
      actorType: "user",
      actorUserId: 17,
      actorUsername: "alice",
      actorClientCode: "unused",
      targetType: "user",
      targetId: 17,
      targetName: "Alice",
      requestId,
      traceId: "trace-17",
      route: "/sso/token",
      method: "GET",
      details: { nested: { token: "secret", result: "accepted" } },
      eventTime,
    });
  });

  const rows = await postgres.db.select().from(auditLogs).where(eq(auditLogs.requestId, requestId));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    action: "auth.login.local",
    outcome: "success",
    actorType: "user",
    actorUserId: 17,
    actorUsername: "alice",
    actorClientCode: null,
    targetType: "user",
    targetId: 17,
    sourceApp: "sso-api",
    requestId,
    traceId: "trace-17",
    route: "/sso/token",
    method: "GET",
    eventTime,
    details: { actorName: "Alice", targetName: "Alice", nested: { token: "[REDACTED]", result: "accepted" } },
  });
});

test("persists redacted credential fields and strips prototype keys from audit details", async () => {
  const requestId = "audit-credential-redaction-test";
  const metadata: unknown = JSON.parse('{"__proto__":{"polluted":true},"nested":{"constructor":{"x":1}}}');
  const writer = createAuditLogWriter({ auditRepository: createAuditRepository(postgres.db), sourceApp: "auth-api" });
  await writer.recordAuditLog({
    action: "self.password.change",
    outcome: "success",
    actorType: "user",
    actorUserId: 17,
    targetType: "user",
    targetId: 17,
    requestId,
    details: { ssoSecret: "sso-secret", newPassword: "new-password", passwordChanged: true, metadata },
  });

  const rows = await postgres.db
    .select({ details: auditLogs.details })
    .from(auditLogs)
    .where(eq(auditLogs.requestId, requestId));
  expect(rows).toHaveLength(1);
  const details = rows[0]?.details;
  expect(details).toEqual({
    ssoSecret: "[REDACTED]",
    newPassword: "[REDACTED]",
    passwordChanged: true,
    metadata: { nested: {} },
  });
  expect(JSON.stringify(details)).not.toMatch(/"(?:__proto__|constructor|prototype)":/);
});

test("rolls back the audit event when the owning transaction fails", async () => {
  const requestId = "audit-rollback-test";
  const failure = new Error("abort caller transaction");
  const error = await postgres.db
    .transaction(async (tx) => {
      const writer = createAuditLogWriter({ auditRepository: createAuditRepository(tx), sourceApp: "integration-api" });
      await writer.recordAuditLog({
        action: "internal.delegation.create",
        outcome: "success",
        actorType: "client",
        actorClientCode: "directory-client",
        targetType: "delegation",
        requestId,
      });
      throw failure;
    })
    .catch((cause: unknown) => cause);

  const rows = await postgres.db.select().from(auditLogs).where(eq(auditLogs.requestId, requestId));
  expect(error).toBe(failure);
  expect(rows).toEqual([]);
});
