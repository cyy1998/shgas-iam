import { InvalidMobileError, MobileAlreadyExistsError } from "@backend/directory/domain/user";
import { withApiRequestContext } from "@backend/surfaces/auth/services/audit/audit.context";
import { buildSmsCodeSendAudit } from "@backend/surfaces/auth/services/audit/events/auth.audit";
import { buildMobileBindInvalidCodeAudit } from "@backend/surfaces/auth/services/audit/events/self-user.audit";
import { InvalidVerificationCodeError, SmsCooldownError, SmsUnavailableError } from "../mobile/mobile.error";
import type { UserMobileBindingDeps, UserRequestOptions } from "./user.port";

const SUBJECT_WINDOW_SECONDS = 600;
const SUBJECT_SEND_LIMIT = 10;
const acquireSubjectBudget = `
local count = tonumber(redis.call("GET", KEYS[1]) or "0")
if count >= tonumber(ARGV[1]) then
  return math.max(1, redis.call("TTL", KEYS[1]))
end
if redis.call("INCR", KEYS[1]) == 1 then
  redis.call("EXPIRE", KEYS[1], ARGV[2])
end
return 0
`;

export function createUserMobileBinding(deps: UserMobileBindingDeps) {
  async function sendBindingCode(userId: number, inputPhoneNumber: string, options: UserRequestOptions = {}) {
    const phone = inputPhoneNumber.trim();
    if (!deps.checkValidPhoneNumber(phone)) throw new InvalidMobileError("无效手机号");
    const wait = await deps.redis
      .eval(acquireSubjectBudget, 1, `sms-bind-send:subject:${userId}`, SUBJECT_SEND_LIMIT, SUBJECT_WINDOW_SECONDS)
      .catch(() => {
        throw new SmsUnavailableError();
      });
    if (typeof wait !== "number") throw new SmsUnavailableError();
    if (wait > 0) throw new SmsCooldownError(wait);
    if (await deps.userRepository.isMobileRegisteredByOtherUser(phone, userId)) {
      throw new MobileAlreadyExistsError("手机号已存在");
    }

    const result = await deps.smsChallenge.issue({ purpose: "bind_mobile", userId, phone });
    await deps.auditLogWriter.recordAuditLog(
      withApiRequestContext(options.requestContext, {
        ...buildSmsCodeSendAudit({ phoneNumber: phone, usage: "bind_mobile" }),
        actorType: "user",
        actorUserId: userId,
      }),
    );
    return result;
  }

  async function consumeBindingCode(
    userId: number,
    phoneNumber: string,
    code: string,
    options: UserRequestOptions = {},
  ) {
    if (!deps.checkValidPhoneNumber(phoneNumber)) {
      throw new InvalidMobileError("无效手机号");
    }
    const result = await deps.smsChallenge.consume({ purpose: "bind_mobile", userId, phone: phoneNumber }, code);
    if (result !== "verified") {
      await deps.auditLogWriter.recordAuditLog(
        withApiRequestContext(options.requestContext, buildMobileBindInvalidCodeAudit(userId, phoneNumber)),
      );
      throw new InvalidVerificationCodeError("验证码错误");
    }
  }

  return { sendBindingCode, consumeBindingCode };
}

export type UserMobileBinding = ReturnType<typeof createUserMobileBinding>;
