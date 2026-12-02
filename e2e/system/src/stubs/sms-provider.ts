import { createHmac, timingSafeEqual } from "node:crypto";

export const smsBindingUsername = "e2e-wecom-sms";
export const smsBindingMobile = "13800005558";
export const accountBindingMobile = "13800005559";
export const smsSignatureKey = "e2e-sms";

export interface SmsDeliveryTarget {
  phoneNumber: string;
  purpose: "短信登录" | "找回密码" | "绑定或更换手机号" | "企业微信扫码绑定";
}

const challengeMessage =
  /^您正在进行(短信登录|找回密码|绑定或更换手机号|企业微信扫码绑定)，验证码：([0-9]{6})。请于北京时间 [0-9]{2}\/[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} 前使用，请勿向他人透露验证码。$/u;
const fixturePhones = new Set([smsBindingMobile, accountBindingMobile]);

export function createSmsStub() {
  const codes = new Map<string, string>();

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
        !fixturePhones.has(body.mobile) ||
        body.origin !== "SHGAS" ||
        !Number.isSafeInteger(body.timestamp) ||
        typeof body.message !== "string" ||
        typeof body.signature !== "string"
      ) {
        return Response.json(failure, { status: 400 });
      }
      const [, purpose, code] = challengeMessage.exec(body.message) ?? [];
      const expected = createHmac("sha256", smsSignatureKey)
        .update(`${body.timestamp}${body.origin}${body.mobile}${body.message}`)
        .digest("hex");
      const actualBytes = Buffer.from(body.signature);
      const expectedBytes = Buffer.from(expected);
      if (
        !purpose ||
        !code ||
        actualBytes.length !== expectedBytes.length ||
        !timingSafeEqual(actualBytes, expectedBytes)
      ) {
        return Response.json(failure, { status: 400 });
      }

      codes.set(`${body.mobile}:${purpose}`, code);
      return Response.json({ resultCode: "0000", resultInfo: "ok", result: "" });
    },
    latestCode(phoneNumber: string | null, purpose: string | null) {
      return codes.get(`${phoneNumber}:${purpose}`) ?? null;
    },
    reset() {
      codes.clear();
    },
  };
}
