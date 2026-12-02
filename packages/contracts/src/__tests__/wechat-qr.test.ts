import { expect, test } from "bun:test";
import { WechatQrBindSmsSchema } from "../auth/wechat-qr";

test("WeCom binding preserves leading zeros and requires exactly six ASCII digits", () => {
  const phoneNumber = "13800005558";
  expect(WechatQrBindSmsSchema.parse({ phoneNumber, code: "004567" }).code).toBe("004567");
  for (const code of ["4567", "12345", "1234567", "１２３４５６", "004567 ", 456789]) {
    expect(WechatQrBindSmsSchema.safeParse({ phoneNumber, code }).success).toBe(false);
  }
});
