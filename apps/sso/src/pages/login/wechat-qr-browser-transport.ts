import type { LoginContinuation } from "@sso/domain/login-continuation";
import type { WechatQrTransport } from "@sso/domain/wechat-qr-controller";
import {
  bindWechatQrPassword,
  bindWechatQrSms,
  completeWechatQr,
  sendWechatQrSms,
  startWechatQr,
  subscribeWechatQr,
} from "@sso/services/wechat-qr";

export function createBrowserWechatQrTransport(continuation: LoginContinuation): WechatQrTransport {
  return {
    start: (signal) => startWechatQr(continuation, signal),
    complete: (id) => completeWechatQr(continuation, id),
    bindPassword: (id, values) => bindWechatQrPassword(continuation, id, values),
    bindSms: (id, values) => bindWechatQrSms(continuation, id, values),
    sendSms: (id, values) => sendWechatQrSms(continuation, id, values),
    subscribe: (id, onStatus) => subscribeWechatQr(continuation, id, onStatus),
  };
}
