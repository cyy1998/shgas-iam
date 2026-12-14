import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import { createHumanRiskService, type HumanRiskStore } from "./human-risk.service";
import { HumanVerificationRequiredError } from "./human-verification.error";
import type { HumanVerificationConfig, HumanVerificationContext, LoginRiskAction } from "./human-verification.type";
import { HumanVerificationAction } from "./human-verification-action";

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

interface HumanVerificationCoreDeps {
  readConfig: () => Promise<HumanVerificationConfig>;
  riskStore: HumanRiskStore;
  capVerifier: {
    consumeAction(token: string): Promise<string | null>;
    validateToken(token: string): Promise<{ success: boolean }>;
  };
  image: {
    issueTicket(
      action: HumanVerificationAction,
      context: HumanVerificationContext,
      config: HumanVerificationConfig,
    ): Promise<string | undefined>;
    verifyProof(
      action: HumanVerificationAction,
      context: HumanVerificationContext,
      config: HumanVerificationConfig,
    ): Promise<boolean>;
  };
  logger: {
    info(fields: object, message: string): void;
    warn(fields: object, message: string): void;
  };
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

export function createHumanVerificationCore(deps: HumanVerificationCoreDeps) {
  const { readConfig, capVerifier, image, logger } = deps;
  const risk = createHumanRiskService(deps);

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

    const storedAction = await capVerifier.consumeAction(token);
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

    const result = await capVerifier.validateToken(token);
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
  };
}
