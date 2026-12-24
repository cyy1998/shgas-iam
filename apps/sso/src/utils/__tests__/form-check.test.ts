import { mobileNumberCases, newPasswordCases } from "@iam/contracts-auth/testing";
import { describe, expect, it } from "vitest";
import { confirmPasswordRule, passwordRule, phoneRule } from "../form-check";

describe("form-check rules", () => {
  it.each(mobileNumberCases)("validates the full mobile number '$input'", async ({ input, normalized }) => {
    const result = phoneRule.validator({}, input);
    if (normalized === null) await expect(result).rejects.toThrow("请输入正确的手机号");
    else await expect(result).resolves.toBeUndefined();
  });

  it.each(newPasswordCases)("validates the raw new password '$password'", async ({ password, valid }) => {
    const result = passwordRule.validator({}, password);
    if (valid) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toThrow();
  });

  it("keeps the field-specific required and password strength messages", async () => {
    await expect(phoneRule.validator({}, "")).rejects.toThrow("请输入手机号");
    await expect(passwordRule.validator({}, "")).rejects.toThrow("请输入密码");
    await expect(passwordRule.validator({}, "A1b2")).rejects.toThrow("密码长度不得小于 8 位");
    await expect(passwordRule.validator({}, "abcdefgh")).rejects.toThrow("密码必须同时包含字母和数字");
  });

  it("requires confirmation password to match the original password", async () => {
    const rule = confirmPasswordRule(() => "Abc12345");

    await expect(rule.validator({}, "Abc12345")).resolves.toBeUndefined();
    await expect(rule.validator({}, "")).rejects.toThrow("请再次输入密码");
    await expect(rule.validator({}, " Abc12345 ")).rejects.toThrow("两次输入的密码不一致");
    await expect(rule.validator({}, "Abc123456")).rejects.toThrow("两次输入的密码不一致");
  });
});
