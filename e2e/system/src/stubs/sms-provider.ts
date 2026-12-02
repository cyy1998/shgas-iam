import { createHmac, timingSafeEqual } from "node:crypto";

export const smsBindingUsername = "e2e-wecom-sms";
export const smsBindingMobile = "13800005558";
export const smsSignatureKey = "e2e-sms";

const challengeMessage =
  /^您正在进行(?:短信登录|找回密码|绑定或更换手机号|企业微信扫码绑定)，验证码：([0-9]{6})。请于北京时间 [0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} 前使用，请勿向他人透露验证码。$/u;
const legacyMessage = /^验证码：([0-9]{4})$/u;

export function createSmsStub() {
  let latestSmsCode: string | null = null;

  return {
    async handle(request: Request): Promise<Response> {
      const failure = { resultCode: "-1", resultInfo: "unexpected provider request", result: "" };
      const url = new URL(request.url);
      if (url.pathname !== "/test-sms" || request.method !== "POST") {
        return Response.json(failure, { status: 400 });
      }
      const body = await request.json().catch(() => null);
      if (
        !body ||
        typeof body !== "object" ||
        body.mobile !== smsBindingMobile ||
        body.origin !== "SHGAS" ||
        !Number.isSafeInteger(body.timestamp) ||
        typeof body.message !== "string" ||
        typeof body.signature !== "string"
      ) {
        return Response.json(failure, { status: 400 });
      }
      const code = challengeMessage.exec(body.message)?.[1] ?? legacyMessage.exec(body.message)?.[1];
      const expected = createHmac("sha256", smsSignatureKey)
        .update(`${body.timestamp}${body.origin}${body.mobile}${body.message}`)
        .digest("hex");
      const actualBytes = Buffer.from(body.signature);
      const expectedBytes = Buffer.from(expected);
      if (!code || actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
        return Response.json(failure, { status: 400 });
      }

      latestSmsCode = code;
      return Response.json({ resultCode: "0000", resultInfo: "ok", result: "" });
    },
    latestCode() {
      return latestSmsCode;
    },
    reset() {
      latestSmsCode = null;
    },
  };
}
