import type { PublicSmsUsage } from "@iam/contracts-auth";
import type { SystemConfigValueMap } from "@iam/contracts-directory";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";

export type HumanVerificationContext = {
  subject?: string;
  imageCaptchaProof?: string;
  wechatQrRequestId?: string;
  sms?: { usage: PublicSmsUsage; username?: string; phoneNumber?: string };
  ip?: string;
  requestId?: string | null;
  traceId?: string | null;
};

export function createHumanVerificationContext(
  requestContext: Pick<AuditRequestContext, "ip" | "requestId" | "traceId"> | null | undefined,
  subject?: string,
): HumanVerificationContext {
  return {
    subject,
    ip: requestContext?.ip ?? undefined,
    requestId: requestContext?.requestId ?? null,
    traceId: requestContext?.traceId ?? null,
  };
}

export type HumanVerificationConfig = SystemConfigValueMap["human_verification"];
