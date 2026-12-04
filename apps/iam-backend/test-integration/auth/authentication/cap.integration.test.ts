import { expect, spyOn, test } from "bun:test";
import { HumanVerificationAction } from "@backend/surfaces/auth/enums/humanVerification.action";
import { type CapClient, createCapClient } from "@backend/surfaces/auth/lib/integrations/cap";
import { createCapService } from "@backend/surfaces/auth/services/human-verification/cap.service";
import { createHumanRiskService } from "@backend/surfaces/auth/services/human-verification/human-risk.service";
import { HumanVerificationRequiredError } from "@backend/surfaces/auth/services/human-verification/human-verification.error";
import pino from "pino";
import { useAuthRedis } from "../support/auth-testkit";

const getRedis = useAuthRedis();

async function fixture(capEnabled = true) {
  const {
    clients: { redis },
  } = await getRedis().openScope("cap", ["redis"]);
  const capClient = createCapClient({ redis, clock: { now: Date.now } });
  const logger = pino({ enabled: false });
  const service = createCapService({
    capClient,
    redis,
    logger,
    riskService: { shouldRequireVerification: async () => true },
    config: {
      capEnabled,
      siteKey: "test-cap-site",
      secret: "test-cap-secret",
      challengeTtlMs: 60_000,
      tokenTtlSeconds: 60,
    },
  });
  return { capClient, service, logger };
}

async function createSolvedChallenge(capClient: CapClient) {
  const { token } = await capClient.createChallenge({ challengeCount: 1, challengeDifficulty: 0, expiresMs: 60_000 });
  if (!token) throw new Error("Expected a CAP challenge token");
  return { token, solutions: [0] };
}

test("allows one concurrent verification of a CAP action token", async () => {
  const { capClient, service } = await fixture();
  const action = HumanVerificationAction.PasswordLogin;
  const redeemed = await service.redeemChallenge(await createSolvedChallenge(capClient), action);
  if (!redeemed.success || !redeemed.token) throw new Error("Expected the CAP challenge to redeem");
  const token = redeemed.token;

  const results = await Promise.all(
    Array.from({ length: 20 }, async () => {
      try {
        await service.verifyTokenForAction(action, token);
        return true;
      } catch (error) {
        if (!(error instanceof HumanVerificationRequiredError)) throw error;
        return false;
      }
    }),
  );

  const succeeded = results.filter(Boolean).length;
  expect(succeeded).toBe(1);
});

test("allows one concurrent validation of a CAP token", async () => {
  const { capClient } = await fixture();
  const redeemed = await capClient.redeemChallenge(await createSolvedChallenge(capClient));
  if (!redeemed.success || !redeemed.token) throw new Error("Expected the CAP challenge to redeem");
  const token = redeemed.token;

  const results = await Promise.all(Array.from({ length: 20 }, () => capClient.validateToken(token)));

  const succeeded = results.filter((result) => result.success).length;
  expect(succeeded).toBe(1);
});

test("allows one concurrent redemption of a CAP challenge", async () => {
  const { capClient } = await fixture();
  const input = await createSolvedChallenge(capClient);

  const results = await Promise.all(Array.from({ length: 20 }, () => capClient.redeemChallenge(input)));

  const succeeded = results.filter((result) => result.success).length;
  expect(succeeded).toBe(1);
});

test("skips token validation when CAP is disabled", async () => {
  const { capClient, service } = await fixture(false);
  const validate = spyOn(capClient, "validateToken");
  await service.verifyTokenForAction(HumanVerificationAction.PasswordLogin, "unused");
  expect(validate).not.toHaveBeenCalled();
});

test("logs verification requirements and successful validation with request context", async () => {
  const { capClient, logger, service } = await fixture();
  const action = HumanVerificationAction.PasswordLogin;
  const redeemed = await service.redeemChallenge(await createSolvedChallenge(capClient), action);
  if (!redeemed.success || !redeemed.token) throw new Error("Expected the CAP challenge to redeem");
  const info = spyOn(logger, "info");
  const validate = spyOn(capClient, "validateToken");
  const context = {
    ip: "203.0.113.10",
    requestId: "req-cap",
    subject: "zhangsan",
    traceId: "11111111111111111111111111111111",
  };
  await service.ensureActionAllowed(action, redeemed.token, context);
  expect(validate).toHaveBeenCalledWith(redeemed.token);
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({ event: "human_verification.required", action, ...context }),
    "human verification required for action",
  );
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "human_verification.token.validated",
      requestId: context.requestId,
      traceId: context.traceId,
    }),
    "human verification token validated",
  );
});

test("requires CAP for SMS send and tracks login failures independently by subject and IP", async () => {
  const {
    clients: { redis },
  } = await getRedis().openScope("human-risk", ["redis"]);
  const service = createHumanRiskService({
    redis,
    config: { capEnabled: true, windowSeconds: 60, loginFailureThreshold: 2, lookupThreshold: 2 },
  });
  const action = HumanVerificationAction.PasswordLogin;
  const context = { ip: "203.0.113.10", subject: "zhangsan" };
  expect(await service.shouldRequireVerification(HumanVerificationAction.SendSmsCode, context)).toBe(true);
  await service.recordLoginFailure(action, context);
  expect(await service.shouldRequireVerification(action, context)).toBe(false);
  await service.recordLoginFailure(action, context);
  expect(await service.shouldRequireVerification(action, { ip: context.ip })).toBe(true);
  expect(await service.shouldRequireVerification(action, { subject: context.subject })).toBe(true);
});
