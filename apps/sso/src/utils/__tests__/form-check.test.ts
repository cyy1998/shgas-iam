import { describe, expect, it } from "vitest";
import { confirmPasswordRule, passwordRule, phoneRule } from "../form-check";

describe("form-check rules", () => {
  it("validates mainland China mobile phone numbers", async () => {
    await expect(phoneRule.validator({}, "13800000000")).resolves.toBeUndefined();
    await expect(phoneRule.validator({}, "")).rejects.toThrow("请输入手机号");
    await expect(phoneRule.validator({}, "23800000000")).rejects.toThrow("请输入正确的手机号");
  });

  it("requires password length, letters, digits and no spaces", async () => {
    await expect(passwordRule.validator({}, "Abc12345")).resolves.toBeUndefined();
    await expect(passwordRule.validator({}, "")).rejects.toThrow("请输入密码");
    await expect(passwordRule.validator({}, "A1b2")).rejects.toThrow("密码长度不得小于 8 位");
    await expect(passwordRule.validator({}, "abcdefgh")).rejects.toThrow("密码必须同时包含字母和数字");
    await expect(passwordRule.validator({}, "Abc 12345")).rejects.toThrow("密码不能包含空格");
  });

  it("requires confirmation password to match the original password", async () => {
    const rule = confirmPasswordRule(() => "Abc12345");

    await expect(rule.validator({}, "Abc12345")).resolves.toBeUndefined();
    await expect(rule.validator({}, "")).rejects.toThrow("请再次输入密码");
    await expect(rule.validator({}, "Abc123456")).rejects.toThrow("两次输入的密码不一致");
  });
});
