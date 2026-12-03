import { afterEach, expect, test } from "bun:test";
import { HumanVerificationAction } from "@auth-api/enums/humanVerification.action";
import { type CapClient, createCapClient } from "@auth-api/lib/integrations/cap";
import { createCapService } from "@auth-api/services/human-verification/cap.service";
import { HumanVerificationRequiredError } from "@auth-api/services/human-verification/human-verification.error";
import pino from "pino";
import { authRedis, resetAuthApiRedisTestDatabase } from "../support/redis.fixture";

afterEach(resetAuthApiRedisTestDatabase);

async function fixture() {
  const {
    clients: { redis },
  } = await authRedis.openScope("cap", ["redis"]);
  const capClient = createCapClient({ redis, clock: { now: Date.now } });
  const service = createCapService({
    capClient,
    redis,
    logger: pino({ enabled: false }),
    riskService: { shouldRequireVerification: async () => true },
    config: {
      capEnabled: true,
      siteKey: "test-cap-site",
      secret: "test-cap-secret",
      challengeTtlMs: 60_000,
      tokenTtlSeconds: 60,
    },
  });
  return { capClient, service };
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
