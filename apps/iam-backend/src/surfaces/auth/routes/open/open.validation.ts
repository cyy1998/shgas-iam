import { BadRequestError } from "@backend/platform/runtime/errors";

export function requirePhoneNumber(phoneNumber?: string): string {
  if (!phoneNumber) {
    throw new BadRequestError("手机号不能为空");
  }
  return phoneNumber;
}

export function requireRecoveryUsername(username?: string): string {
  if (!username || [...username].length > 64) throw new BadRequestError("用户名无效");
  return username;
}
