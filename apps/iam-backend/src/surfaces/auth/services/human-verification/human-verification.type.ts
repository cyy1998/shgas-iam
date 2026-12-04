import type { ApiRequestContext } from "@backend/surfaces/auth/services/audit/audit.context";
import type { PublicSmsUsage } from "@iam/contracts-auth";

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
  requestContext: Pick<ApiRequestContext, "ip" | "requestId" | "traceId"> | null | undefined,
  subject?: string,
): HumanVerificationContext {
  return {
    subject,
    ip: requestContext?.ip ?? undefined,
    requestId: requestContext?.requestId ?? null,
    traceId: requestContext?.traceId ?? null,
  };
}
