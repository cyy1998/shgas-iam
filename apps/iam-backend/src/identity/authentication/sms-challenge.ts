export { buildSmsCodeSendAudit } from "./internal/auth.audit";
export { createSmsClient, type SmsClient } from "./internal/integrations/sms.client";
export {
  InvalidVerificationCodeError,
  SmsCooldownError,
  SmsSendFailedError,
  SmsUnavailableError,
} from "./internal/sms-challenge/mobile.error";
export { mobileCodeCooldownKey } from "./internal/sms-challenge/mobile-code-cooldown";
export { isValidMobileNumber } from "./internal/sms-challenge/mobile-number";
export { createSmsChallengeService, type SmsChallengeService } from "./internal/sms-challenge/sms-challenge.service";
export type {
  SmsChallengeConfig,
  SmsChallengeConsumeResult,
  SmsChallengePolicy,
  SmsChallengeRedisPort,
  SmsChallengeScope,
} from "./internal/sms-challenge/sms-challenge.type";
export { createSmsSendRateLimit } from "./internal/sms-challenge/sms-send-rate-limit";
