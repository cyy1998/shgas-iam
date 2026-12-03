import { describe, expect, mock, spyOn, test } from "bun:test";
import { HumanVerificationAction } from "@auth-api/enums/humanVerification.action";
import { createCapService } from "@auth-api/services/human-verification/cap.service";
import { HumanVerificationRequiredError } from "@auth-api/services/human-verification/human-verification.error";
import type { CapServiceDeps } from "@auth-api/services/human-verification/human-verification.port";
import { createMemoryRedis } from "@auth-api/testing/fakes";
import pino from "pino";

function createService(capEnabled = true) {
  const capClient = {
    createChallenge: mock(async () => ({ challenge: { c: 1, s: 2, d: 3 }, expires: 10, token: "challenge" })),
    redeemChallenge: mock(async () => ({ success: true, token: "redeemed" })),
    validateToken: mock(async () => ({ success: true })),
  };
  const logger = pino({ enabled: false });
  const service = createCapService({
    capClient,
    redis: createMemoryRedis() as unknown as CapServiceDeps["redis"],
    logger,
    riskService: { shouldRequireVerification: mock(async () => true) },
    config: {
      capEnabled,
      siteKey: "site",
      secret: "secret",
      challengeTtlMs: 60_000,
      tokenTtlSeconds: 60,
    },
  });
  return { capClient, logger, service };
}

describe("createCapService", () => {
  test("redeems challenge tokens for an action and verifies them once", async () => {
    const { capClient, service } = createService();

    const redeemed = await service.redeemChallenge(
      { token: "challenge", solutions: [1, 2] },
      HumanVerificationAction.PasswordLogin,
    );
    expect(redeemed).toEqual({ success: true, token: "redeemed" });

    await service.verifyTokenForAction(HumanVerificationAction.PasswordLogin, "redeemed");
    expect(capClient.validateToken).toHaveBeenCalledWith("redeemed");
  });

  test("allows one concurrent verification of an action token", async () => {
    const { service } = createService();
    const action = HumanVerificationAction.PasswordLogin;
    await service.redeemChallenge({ token: "challenge", solutions: [1, 2] }, action);

    const results = await Promise.all(
      Array.from({ length: 20 }, async () => {
        try {
          await service.verifyTokenForAction(action, "redeemed");
          return true;
        } catch (error) {
          if (!(error instanceof HumanVerificationRequiredError)) throw error;
          return false;
        }
      }),
    );

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test("skips token validation when Cap is disabled", async () => {
    const { capClient, service } = createService(false);

    await service.verifyTokenForAction(HumanVerificationAction.PasswordLogin, "unused");
    expect(capClient.validateToken).not.toHaveBeenCalled();
  });

  test("logs human verification events with observability fields", async () => {
    const { logger, service } = createService();
    const info = spyOn(logger, "info");

    await service.redeemChallenge(
      {
        token: "challenge",
        solutions: [1, 2],
      },
      HumanVerificationAction.PasswordLogin,
    );
    await service.ensureActionAllowed(HumanVerificationAction.PasswordLogin, "redeemed", {
      ip: "203.0.113.10",
      requestId: "req-cap",
      subject: "zhangsan",
      traceId: "11111111111111111111111111111111",
    });

    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "human_verification.required",
        action: HumanVerificationAction.PasswordLogin,
        requestId: "req-cap",
        traceId: "11111111111111111111111111111111",
        ip: "203.0.113.10",
        subject: "zhangsan",
      }),
      "human verification required for action",
    );
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "human_verification.token.validated",
        requestId: "req-cap",
        traceId: "11111111111111111111111111111111",
      }),
      "human verification token validated",
    );
  });
});
