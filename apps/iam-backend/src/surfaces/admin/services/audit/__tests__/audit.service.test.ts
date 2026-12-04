import { expect, mock, test } from "bun:test";
import { unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { AuditLogPaginationQueryDtoSchema } from "../audit.schema";
import { createAdminAuditService } from "../audit.service";

test("writes a redacted audit record with the Admin source app", async () => {
  const createAuditLog = mock(async () => {});
  const service = createAdminAuditService({
    auditRepository: { createAuditLog, searchAuditLogsPaged: unexpectedTestCall },
  });
  await service.recordAuditLog({
    action: "admin.client.rotate_secret",
    outcome: "success",
    actorType: "admin",
    actorUserId: 1,
    actorUsername: "admin",
    targetType: "client",
    targetCode: "portal",
    details: { clientSecret: "secret", secretRotated: true },
  });
  expect(createAuditLog).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "admin.client.rotate_secret",
      actorType: "admin",
      actorUserId: 1,
      actorUsername: "admin",
      actorClientCode: null,
      actorSystemKey: null,
      sourceApp: "iam-admin",
      details: { clientSecret: "[REDACTED]", secretRotated: true },
    }),
  );
});

test("deduplicates exact audit filters and paginates by the repository total", async () => {
  const traceId = "11111111111111111111111111111111";
  const action = "auth.login.password.failure";
  const row = {
    id: 1,
    eventTime: new Date("2026-01-01"),
    action,
    outcome: "failure",
    actorType: "admin",
    actorUserId: 1,
    actorUsername: "admin",
    actorClientCode: null,
    actorSystemKey: null,
    targetType: "user",
    targetId: 1001,
    targetCode: "worker",
    sourceApp: "iam-admin",
    requestId: null,
    traceId,
    ip: null,
    userAgent: null,
    route: null,
    method: null,
    details: {},
  } as const;
  const conditions = { targetType: "user", targetId: 1001, traceId, outcome: "failure" };
  const searchAuditLogsPaged = mock(async () => ({ rows: [row], total: 21 }));
  const service = createAdminAuditService({
    auditRepository: { createAuditLog: unexpectedTestCall, searchAuditLogsPaged },
  });
  const actions = [action, "external.import.failure"];
  const result = await service.searchAuditLogsForAdmin(
    AuditLogPaginationQueryDtoSchema.parse({
      conditions: { ...conditions, action, actions },
      pageNum: 3,
      pageSize: 10,
    }),
  );
  expect(searchAuditLogsPaged).toHaveBeenCalledWith({
    conditions: { ...conditions, actions },
    pageNum: 3,
    pageSize: 10,
  });
  expect(result).toMatchObject({
    result: [{ action, traceId, targetId: 1001 }],
    total: 21,
    pageNum: 3,
    pageSize: 10,
    pages: 3,
  });
});
