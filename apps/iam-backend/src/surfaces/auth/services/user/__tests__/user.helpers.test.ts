import { describe, expect, mock, test } from "bun:test";
import { createUserMobileBinding } from "@backend/surfaces/auth/services/user/user-mobile-binding.helper";
import { createUserPasswordHelper } from "@backend/surfaces/auth/services/user/user-password.helper";
import { createFakePasswordHasher } from "@backend/surfaces/auth/testing/fakes";

describe("user helper factories", () => {
  test("hashes and verifies passwords through injected hasher", async () => {
    const passwordHelper = createUserPasswordHelper({
      passwordHasher: createFakePasswordHasher(),
    });

    const hashed = await passwordHelper.hashUserPassword("Abcd1234");
    expect(hashed).toBe("hashed:Abcd1234");
    const verified = await passwordHelper.verifyUserPassword({ password: "hashed:Abcd1234" }, "Abcd1234");
    expect(verified).toBe(true);
    expect(() => passwordHelper.assertStrongPassword("short")).toThrow("新密码强度过低");
  });

  test("records mobile binding failures with request context", async () => {
    const auditLogWriter = {
      recordAuditLog: mock(async () => undefined),
    };
    const mobileBinding = createUserMobileBinding({
      userRepository: { isMobileRegisteredByOtherUser: async () => false },
      auditLogWriter,
      checkValidPhoneNumber: () => true,
      redis: { eval: async () => 0 },
      smsChallenge: {
        issue: async () => ({ retryAfterSeconds: 60 }),
        consume: async () => "invalid",
      },
    });

    let failure: unknown;
    try {
      await mobileBinding.consumeBindingCode(1, "13800000000", "004217", {
        requestContext: {
          sourceApp: "iam",
          requestId: "req-mobile-bind",
          traceId: "11111111111111111111111111111111",
          ip: "203.0.113.10",
          userAgent: "user-helper-test",
          route: "/auth/account/mobile",
          method: "POST",
        },
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ message: "验证码错误" });

    expect(auditLogWriter.recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "self.mobile.bind",
        outcome: "failure",
        requestId: "req-mobile-bind",
        traceId: "11111111111111111111111111111111",
      }),
    );
  });
});
