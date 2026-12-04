import { expect, test } from "bun:test";
import { createRequestPasswordResetCodeUseCase } from "@backend/surfaces/auth/use-cases/account-recovery/request-password-reset-code/request-password-reset-code.use-case";
import type { AuditLogInput } from "@iam/contracts-directory/audit";

const boundAccount = {
  id: 1,
  username: "zhangsan",
  mobile: "17721462865",
  subjectIdentifier: "20000000-0000-4000-8000-000000000001",
};

test("requests a password-reset code for the bound mobile before auditing", async () => {
  const events: string[] = [];
  const useCase = createRequestPasswordResetCodeUseCase({
    auditLogWriter: {
      recordAuditLog: async () => {
        events.push("audit");
      },
    },
    boundMobileResolver: {
      resolveBoundAccount: async () => {
        events.push("resolve");
        return boundAccount;
      },
    },
    smsChallenge: {
      issue: async () => {
        events.push("send");
        return { retryAfterSeconds: 60 };
      },
    },
  });

  await useCase.execute({ username: "zhangsan" });

  expect(events).toEqual(["resolve", "send", "audit"]);
});

test("records the existing masked password-reset code audit", async () => {
  let audit: AuditLogInput | undefined;
  const useCase = createRequestPasswordResetCodeUseCase({
    auditLogWriter: {
      recordAuditLog: async (input) => {
        audit = input;
      },
    },
    boundMobileResolver: {
      resolveBoundAccount: async () => boundAccount,
    },
    smsChallenge: {
      issue: async () => ({ retryAfterSeconds: 60 }),
    },
  });

  await useCase.execute(
    { username: "zhangsan" },
    {
      requestContext: {
        sourceApp: "iam",
        requestId: "req-1",
        traceId: null,
        ip: null,
        userAgent: null,
        route: null,
        method: null,
      },
    },
  );

  expect(audit).toMatchObject({
    action: "auth.sms_code.send",
    outcome: "success",
    requestId: "req-1",
    details: {
      phoneNumber: "177****2865",
      usage: "password_reset",
      username: "zhangsan",
    },
  });
});

test("does not audit when password-reset SMS send fails", async () => {
  let audited = false;
  const useCase = createRequestPasswordResetCodeUseCase({
    auditLogWriter: {
      recordAuditLog: async () => {
        audited = true;
      },
    },
    boundMobileResolver: {
      resolveBoundAccount: async () => boundAccount,
    },
    smsChallenge: {
      issue: async () => {
        throw new Error("sms failed");
      },
    },
  });

  const [result] = await Promise.allSettled([useCase.execute({ username: "zhangsan" })]);
  expect(result).toMatchObject({ status: "rejected", reason: { message: "sms failed" } });

  expect(audited).toBeFalse();
});

test("propagates password-reset code audit failures", async () => {
  const useCase = createRequestPasswordResetCodeUseCase({
    auditLogWriter: {
      recordAuditLog: async () => {
        throw new Error("audit failed");
      },
    },
    boundMobileResolver: {
      resolveBoundAccount: async () => boundAccount,
    },
    smsChallenge: {
      issue: async () => ({ retryAfterSeconds: 60 }),
    },
  });

  const [result] = await Promise.allSettled([useCase.execute({ username: "zhangsan" })]);
  expect(result).toMatchObject({ status: "rejected", reason: { message: "audit failed" } });
});
