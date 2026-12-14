import { createHmac } from "node:crypto";
import type Redis from "ioredis";
import type { Logger } from "pino";
import { InvalidHumanVerificationSiteError } from "./internal/human-verification/human-verification.error";
import type { HumanVerificationConfig } from "./internal/human-verification/human-verification.type";
import { HumanVerificationAction } from "./internal/human-verification/human-verification-action";
import { createHumanVerificationCore } from "./internal/human-verification/human-verification-core";
import { createImageCaptchaService } from "./internal/human-verification/image-captcha.service";
import { createCapClient } from "./internal/integrations/cap.client";

export { HumanVerificationRequiredError } from "./internal/human-verification/human-verification.error";
export { HumanVerificationAction } from "./internal/human-verification/human-verification-action";
export type { HumanVerificationEvidence } from "./internal/human-verification/human-verification-core";

type CapClientDeps = Parameters<typeof createCapClient>[0];
type ImageCaptchaDeps = Parameters<typeof createImageCaptchaService>[0];

interface HumanVerificationDeps {
  redis: CapClientDeps["redis"] & ImageCaptchaDeps["redis"] & Pick<Redis, "get" | "multi" | "scard">;
  clock: CapClientDeps["clock"];
  logger: Pick<Logger, "info" | "warn">;
  readConfig: () => Promise<HumanVerificationConfig>;
  cap: {
    siteKey: string;
    secret: string;
    challengeTtlMs: number;
    tokenTtlSeconds: number;
  };
  imageCaptcha: Pick<ImageCaptchaDeps, "render" | "challengeTtlMs" | "ticketTtlMs" | "proofTtlMs">;
}

type RedeemInput = {
  token?: string;
  solutions?: number[];
};

const tokenActionKey = (secret: string, token: string) => `cap:token-action:${hashToken(secret, token)}`;

function hashToken(secret: string, token: string) {
  return createHmac("sha256", secret).update(token).digest("hex");
}

export function createHumanVerification(deps: HumanVerificationDeps) {
  const { redis, clock, logger, readConfig, cap } = deps;
  const capClient = createCapClient({ redis, clock });
  const image = createImageCaptchaService({ ...deps.imageCaptcha, redis, clock, readConfig, secret: cap.secret });

  function assertSiteKey(siteKey: string) {
    if (siteKey !== cap.siteKey) throw new InvalidHumanVerificationSiteError();
  }

  async function createCapChallenge(siteKey: string) {
    assertSiteKey(siteKey);
    const { capChallengeCount, capChallengeDifficulty } = await readConfig();
    return await capClient.createChallenge({
      expiresMs: cap.challengeTtlMs,
      challengeCount: capChallengeCount,
      challengeDifficulty: capChallengeDifficulty,
    });
  }

  async function redeemCapChallenge(siteKey: string, input: RedeemInput, action?: string) {
    assertSiteKey(siteKey);
    if (!input.token || !Array.isArray(input.solutions)) {
      return { success: false };
    }
    const result = await capClient.redeemChallenge({
      token: input.token,
      solutions: input.solutions,
    });
    if (result.success && result.token && action && isHumanVerificationAction(action)) {
      await redis.set(tokenActionKey(cap.secret, result.token), action, "EX", cap.tokenTtlSeconds);
    }
    return result;
  }

  function isHumanVerificationAction(value: string): value is HumanVerificationAction {
    return Object.values(HumanVerificationAction).includes(value as HumanVerificationAction);
  }

  const verification = createHumanVerificationCore({
    logger,
    readConfig,
    image,
    capVerifier: {
      consumeAction: (token) => redis.getdel(tokenActionKey(cap.secret, token)),
      validateToken: (token) => capClient.validateToken(token),
    },
    riskStore: {
      countFailures: async (key) => Number((await redis.get(key)) ?? 0),
      countLookups: (key) => redis.scard(key),
      async recordFailure(key, windowSeconds) {
        await redis.multi().incr(key).expire(key, windowSeconds).exec();
      },
      async recordLookup(key, username, windowSeconds) {
        await redis.multi().sadd(key, username).expire(key, windowSeconds).exec();
      },
    },
  });
  return {
    ...verification,
    createCapChallenge,
    redeemCapChallenge,
    createImageChallenge: image.createChallenge,
    verifyImageAnswer: image.verifyAnswer,
  };
}

export type HumanVerification = ReturnType<typeof createHumanVerification>;
