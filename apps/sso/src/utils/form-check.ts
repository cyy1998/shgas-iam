import { getNewPasswordIssue, MOBILE_NUMBER_REGEX, parseMobileNumber, SMS_CODE_REGEX } from "@iam/contracts-auth";

export function createSmsCodeRule(message: string) {
  return { required: true, pattern: SMS_CODE_REGEX, message };
}

export const smsCodeRule = createSmsCodeRule("请输入 6 位数字验证码");

export const wechatPhoneRule = { required: true, pattern: MOBILE_NUMBER_REGEX, message: "请输入正确的手机号" };

export const phoneRule = {
  validator: (_rule: unknown, value: string) => {
    if (!value) return Promise.reject(new Error("请输入手机号"));
    if (!parseMobileNumber(value)) return Promise.reject(new Error("请输入正确的手机号"));
    return Promise.resolve();
  },
};

export const passwordRule = {
  validator: (_rule: unknown, value: string) => {
    if (!value) return Promise.reject(new Error("请输入密码"));
    const issue = getNewPasswordIssue(value);
    if (issue === "too_short") return Promise.reject(new Error("密码长度不得小于 8 位"));
    if (issue === "missing_letter_or_digit") return Promise.reject(new Error("密码必须同时包含字母和数字"));
    return Promise.resolve();
  },
};

export function confirmPasswordRule(getOriginal: () => string | undefined) {
  return {
    validator: (_rule: unknown, value: string) => {
      if (!value) return Promise.reject(new Error("请再次输入密码"));
      if (value !== getOriginal()) return Promise.reject(new Error("两次输入的密码不一致"));
      return Promise.resolve();
    },
  };
}
