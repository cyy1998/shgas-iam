import { createHmac } from "node:crypto";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import type { Logger } from "pino";
import { createHumanRiskService } from "./internal/human-verification/human-risk.service";
import {
  HumanVerificationRequiredError,
  InvalidHumanVerificationSiteError,
} from "./internal/human-verification/human-verification.error";
import type {
  HumanVerificationConfig,
  HumanVerificationContext,
  LoginRiskAction,
} from "./internal/human-verification/human-verification.type";
import { HumanVerificationAction } from "./internal/human-verification/human-verification-action";
import { createImageCaptchaService } from "./internal/human-verification/image-captcha.service";
import { createCapClient } from "./internal/integrations/cap.client";

export { HumanVerificationRequiredError } from "./internal/human-verification/human-verification.error";
export { HumanVerificationAction } from "./internal/human-verification/human-verification-action";

type CapClientDeps = Parameters<typeof createCapClient>[0];
type ImageCaptchaDeps = Parameters<typeof createImageCaptchaService>[0];

interface HumanVerificationDeps {
  redis: CapClientDeps["redis"] & ImageCaptchaDeps["redis"] & Parameters<typeof createHumanRiskService>[0]["redis"];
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

export interface HumanVerificationEvidence {
  capToken?: string;
  imageCaptchaProof?: string;
}

type VerificationRequestContext = Pick<AuditRequestContext, "ip" | "requestId" | "traceId">;

function verificationContext(
  subject: string | undefined,
  evidence: HumanVerificationEvidence,
  requestContext?: VerificationRequestContext,
): HumanVerificationContext {
  return {
    subject,
    imageCaptchaProof: evidence.imageCaptchaProof || undefined,
    ip: requestContext?.ip ?? undefined,
    requestId: requestContext?.requestId ?? null,
    traceId: requestContext?.traceId ?? null,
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

export function createHumanVerification(deps: HumanVerificationDeps) {
  const { redis, clock, logger, readConfig, cap } = deps;
  const capClient = createCapClient({ redis, clock });
  const risk = createHumanRiskService({ redis, readConfig });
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

  async function verificationRequired(
    config: HumanVerificationConfig,
    action: HumanVerificationAction,
    context: HumanVerificationContext,
  ) {
    const ticket = await image.issueTicket(action, context, config);
    return new HumanVerificationRequiredError(undefined, ticket);
  }

  async function verifyRequiredAction(
    config: HumanVerificationConfig,
    action: HumanVerificationAction,
    token: string | undefined,
    context: HumanVerificationContext,
  ) {
    if (context.imageCaptchaProof) {
      if (await image.verifyProof(action, context, config)) {
        logger.info(
          verificationLogFields(SystemLogEvent.HumanVerificationValidated, action, context),
          "image captcha proof validated",
        );
        return;
      }
      logger.warn(
        verificationLogFields(SystemLogEvent.HumanVerificationFailed, action, context),
        "image captcha proof rejected",
      );
      throw await verificationRequired(config, action, context);
    }
    if (!token) {
      logger.warn(
        verificationLogFields(SystemLogEvent.HumanVerificationMissing, action, context),
        "human verification token missing",
      );
      throw await verificationRequired(config, action, context);
    }

    const actionKey = tokenActionKey(cap.secret, token);
    const storedAction = await redis.getdel(actionKey);
    if (storedAction !== action) {
      logger.warn(
        {
          ...verificationLogFields(SystemLogEvent.HumanVerificationMismatch, action, context),
          storedAction,
        },
        "human verification token action mismatch",
      );
      throw await verificationRequired(config, action, context);
    }

    const result = await capClient.validateToken(token);
    if (!result.success) {
      logger.warn(
        verificationLogFields(SystemLogEvent.HumanVerificationFailed, action, context),
        "human verification token validation failed",
      );
      throw await verificationRequired(config, action, context);
    }
    logger.info(
      verificationLogFields(SystemLogEvent.HumanVerificationValidated, action, context),
      "human verification token validated",
    );
  }

  async function ensureActionAllowed(
    action: HumanVerificationAction,
    token: string | undefined,
    context: HumanVerificationContext,
  ) {
    const config = await readConfig();
    if (!config.capEnabled) return;
    const required = await risk.shouldRequireVerification(action, context, config);
    if (required) {
      logger.info(
        {
          ...verificationLogFields(SystemLogEvent.HumanVerificationRequired, action, context),
          hasToken: token !== undefined || context.imageCaptchaProof !== undefined,
        },
        "human verification required for action",
      );
    }
    if (required || context.imageCaptchaProof) {
      await verifyRequiredAction(config, action, token, context);
    }
  }

  async function beginLoginAttempt(
    action: LoginRiskAction,
    subject: string,
    evidence: HumanVerificationEvidence,
    options: { requestContext?: VerificationRequestContext; wechatQrRequestId?: string } = {},
  ) {
    const context = verificationContext(subject, evidence, options.requestContext);
    if (options.wechatQrRequestId) context.wechatQrRequestId = options.wechatQrRequestId;
    await ensureActionAllowed(action, evidence.capToken, context);
    return { recordFailure: () => risk.recordLoginFailure(action, context) };
  }

  async function verifyWechatBindingSmsSend(
    phoneNumber: string,
    evidence: HumanVerificationEvidence,
    wechatQrRequestId: string,
    requestContext: VerificationRequestContext,
  ) {
    await ensureActionAllowed(HumanVerificationAction.WechatBindingSmsSend, evidence.capToken, {
      ...verificationContext(phoneNumber, evidence, requestContext),
      wechatQrRequestId,
    });
  }

  async function verifySmsSend(
    input: HumanVerificationEvidence & NonNullable<HumanVerificationContext["sms"]>,
    requestContext?: VerificationRequestContext,
  ) {
    const { usage, username, phoneNumber } = input;
    const recovery = usage === "password_reset";
    await ensureActionAllowed(HumanVerificationAction.SendSmsCode, input.capToken, {
      ...verificationContext(recovery ? username : (phoneNumber ?? username), input, requestContext),
      sms: { usage, username, phoneNumber: recovery ? undefined : phoneNumber },
    });
  }

  async function verifyPasswordReset(
    username: string,
    evidence: HumanVerificationEvidence,
    requestContext?: VerificationRequestContext,
  ) {
    await ensureActionAllowed(
      HumanVerificationAction.PasswordReset,
      evidence.capToken,
      verificationContext(username, evidence, requestContext),
    );
  }

  async function verifyMaskedMobileLookup(
    username: string,
    evidence: HumanVerificationEvidence,
    requestContext?: VerificationRequestContext,
  ) {
    const context = verificationContext(username, evidence, requestContext);
    await ensureActionAllowed(HumanVerificationAction.OpenUserInfoLookup, evidence.capToken, context);
    await risk.recordOpenUserInfoLookup(username, context);
  }

  return {
    beginLoginAttempt,
    verifyWechatBindingSmsSend,
    verifySmsSend,
    verifyPasswordReset,
    verifyMaskedMobileLookup,
    createCapChallenge,
    redeemCapChallenge,
    createImageChallenge: image.createChallenge,
    verifyImageAnswer: image.verifyAnswer,
  };
}

export type HumanVerification = ReturnType<typeof createHumanVerification>;
