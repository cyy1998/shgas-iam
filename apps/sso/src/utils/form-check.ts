import { SMS_CODE_REGEX } from "@iam/contracts-auth";

export const PHONE_REGEX = /^1\d{10}$/;

export function createSmsCodeRule(message: string) {
  return { required: true, pattern: SMS_CODE_REGEX, message };
}

export const smsCodeRule = createSmsCodeRule("请输入 6 位数字验证码");

export const strictPhoneRule = { required: true, pattern: /^1[3-9]\d{9}$/u, message: "请输入正确的手机号" };

// 至少 8 位、含字母与数字、不含空格
export const PASSWORD_REGEX = /^(?=.*[A-Z])(?=.*\d)(?!.*\s).{8,}$/i;

export const phoneRule = {
  validator: (_rule: unknown, value: string) => {
    if (!value) return Promise.reject(new Error("请输入手机号"));
    if (!PHONE_REGEX.test(value)) return Promise.reject(new Error("请输入正确的手机号"));
    return Promise.resolve();
  },
};

export const passwordRule = {
  validator: (_rule: unknown, value: string) => {
    if (!value) return Promise.reject(new Error("请输入密码"));
    if (value.length < 8) return Promise.reject(new Error("密码长度不得小于 8 位"));
    if (!/[A-Z]/i.test(value) || !/\d/.test(value)) return Promise.reject(new Error("密码必须同时包含字母和数字"));
    if (/\s/.test(value)) return Promise.reject(new Error("密码不能包含空格"));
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
