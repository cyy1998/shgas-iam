import { createHmac } from "node:crypto";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import type Redis from "ioredis";
import type { Logger } from "pino";
import type { CapClient } from "../integrations/cap.client";
import type { HumanRiskService } from "./human-risk.service";
import { HumanVerificationRequiredError } from "./human-verification.error";
import type { HumanVerificationContext } from "./human-verification.type";
import { HumanVerificationAction } from "./human-verification-action";
import type { ImageCaptchaService } from "./image-captcha.service";

interface CapServiceDeps {
  capClient: Pick<CapClient, "createChallenge" | "redeemChallenge" | "validateToken">;
  imageCaptcha?: Pick<ImageCaptchaService, "issueTicket" | "verifyProof">;
  redis: Pick<Redis, "getdel" | "set">;
  logger: Pick<Logger, "info" | "warn">;
  riskService: Pick<HumanRiskService, "shouldRequireVerification">;
  config: {
    capEnabled: boolean;
    siteKey: string;
    secret: string;
    challengeTtlMs: number;
    challengeCount?: number;
    challengeDifficulty?: number;
    tokenTtlSeconds: number;
  };
}

type RedeemInput = {
  token?: string;
  solutions?: number[];
};

const tokenActionKey = (secret: string, token: string) => `cap:token-action:${hashToken(secret, token)}`;

function hashToken(secret: string, token: string) {
  return createHmac("sha256", secret).update(token).digest("hex");
}

function verificationLogFields(
  event: (typeof SystemLogEvent)[keyof typeof SystemLogEvent],
  action: HumanVerificationAction,
  context?: HumanVerificationContext,
) {
  return {
    event,
    action,
    ...pickObservabilityContext(context),
    ip: context?.ip,
    subject: context?.subject,
  };
}

export function createCapService(deps: CapServiceDeps) {
  function isValidSiteKey(siteKey: string) {
    return siteKey === deps.config.siteKey;
  }

  async function createChallenge() {
    return await deps.capClient.createChallenge({
      expiresMs: deps.config.challengeTtlMs,
      challengeCount: deps.config.challengeCount,
      challengeDifficulty: deps.config.challengeDifficulty,
    });
  }

  async function redeemChallenge(input: RedeemInput, action?: string) {
    if (!input.token || !Array.isArray(input.solutions)) {
      return { success: false };
    }
    const result = await deps.capClient.redeemChallenge({
      token: input.token,
      solutions: input.solutions,
    });
    if (result.success && result.token && action && isHumanVerificationAction(action)) {
      await deps.redis.set(tokenActionKey(deps.config.secret, result.token), action, "EX", deps.config.tokenTtlSeconds);
    }
    return result;
  }

  function isHumanVerificationAction(value: string): value is HumanVerificationAction {
    return Object.values(HumanVerificationAction).includes(value as HumanVerificationAction);
  }

  function verificationRequired(action: HumanVerificationAction, context?: HumanVerificationContext) {
    return new HumanVerificationRequiredError(undefined, context && deps.imageCaptcha?.issueTicket(action, context));
  }

  async function verifyTokenForAction(
    action: HumanVerificationAction,
    token?: string,
    context?: HumanVerificationContext,
  ) {
    if (!deps.config.capEnabled) {
      return;
    }
    if (context?.imageCaptchaProof) {
      if (await deps.imageCaptcha?.verifyProof(action, context)) {
        deps.logger.info(
          verificationLogFields(SystemLogEvent.HumanVerificationValidated, action, context),
          "image captcha proof validated",
        );
        return;
      }
      deps.logger.warn(
        verificationLogFields(SystemLogEvent.HumanVerificationFailed, action, context),
        "image captcha proof rejected",
      );
      throw verificationRequired(action, context);
    }
    if (!token) {
      deps.logger.warn(
        verificationLogFields(SystemLogEvent.HumanVerificationMissing, action, context),
        "human verification token missing",
      );
      throw verificationRequired(action, context);
    }

    const actionKey = tokenActionKey(deps.config.secret, token);
    const storedAction = await deps.redis.getdel(actionKey);
    if (storedAction !== action) {
      deps.logger.warn(
        {
          ...verificationLogFields(SystemLogEvent.HumanVerificationMismatch, action, context),
          storedAction,
        },
        "human verification token action mismatch",
      );
      throw verificationRequired(action, context);
    }

    const result = await deps.capClient.validateToken(token);
    if (!result.success) {
      deps.logger.warn(
        verificationLogFields(SystemLogEvent.HumanVerificationFailed, action, context),
        "human verification token validation failed",
      );
      throw verificationRequired(action, context);
    }
    deps.logger.info(
      verificationLogFields(SystemLogEvent.HumanVerificationValidated, action, context),
      "human verification token validated",
    );
  }

  async function ensureActionAllowed(
    action: HumanVerificationAction,
    token: string | undefined,
    context: HumanVerificationContext,
  ) {
    const required = await deps.riskService.shouldRequireVerification(action, context);
    if (required) {
      deps.logger.info(
        {
          ...verificationLogFields(SystemLogEvent.HumanVerificationRequired, action, context),
          hasToken: token !== undefined || context.imageCaptchaProof !== undefined,
        },
        "human verification required for action",
      );
    }
    if (required || context.imageCaptchaProof) {
      await verifyTokenForAction(action, token, context);
    }
  }

  return {
    isValidSiteKey,
    createChallenge,
    redeemChallenge,
    isHumanVerificationAction,
    verifyTokenForAction,
    ensureActionAllowed,
    HumanVerificationAction,
  };
}

export type CapService = ReturnType<typeof createCapService>;
