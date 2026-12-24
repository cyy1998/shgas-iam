import { expect, test } from "bun:test";
import { getNewPasswordIssue, parseMobileNumber, WechatQrBindSmsSchema, WechatQrSendSmsSchema } from "../index";
import { mobileNumberCases, newPasswordCases } from "./validation-cases";

test.each(mobileNumberCases)(
  "normalizes full mobile numbers for WeCom SMS send and bind: '$input'",
  ({ input, normalized }) => {
    expect(parseMobileNumber(input)).toBe(normalized);
    const send = WechatQrSendSmsSchema.safeParse({ phoneNumber: input });
    const bind = WechatQrBindSmsSchema.safeParse({ phoneNumber: input, code: "004567" });
    for (const result of [send, bind]) {
      expect(result.success ? result.data.phoneNumber : null).toBe(normalized);
    }
  },
);

test.each(newPasswordCases)("checks the unmodified new password '$password'", ({ password, valid }) => {
  expect(getNewPasswordIssue(password) === null).toBe(valid);
});
