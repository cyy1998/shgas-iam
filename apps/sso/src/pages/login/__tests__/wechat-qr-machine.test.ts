import type { WechatQrRequest, WechatQrStatus } from "@iam/contracts-auth";
import { expect, it } from "vitest";
import { getWechatQrStatusText, initialWechatQrState, wechatQrReducer } from "../components/wechat-qr-machine";

const request: WechatQrRequest = {
  decision: "scan",
  requestId: "a".repeat(48),
  mobileUrl: "https://wecom.example.test/scan",
  expiresAt: 300_000,
};
const starting = wechatQrReducer(initialWechatQrState, { type: "start" });
const scan = wechatQrReducer(starting, { type: "request-created", request });

it("shows QR generation and allows retry after a start failure", () => {
  expect(getWechatQrStatusText(initialWechatQrState, false)).toBe("");
  expect(getWechatQrStatusText(starting, true)).toBe("正在生成二维码");
  const failed = wechatQrReducer(starting, { type: "start-failed" });
  expect(getWechatQrStatusText(failed, false)).toBe("无法生成二维码，请重试");
  const retry = wechatQrReducer(failed, { type: "start" });
  const retried = wechatQrReducer(retry, { type: "request-created", request });
  expect(retried).toMatchObject({ kind: "scan", request, status: "waiting" });
});

it("shows continuation without retaining a QR request when the session is already valid", () => {
  const continued = wechatQrReducer(starting, { type: "start-continued" });
  expect(continued).toEqual({ kind: "idle" });
  expect(getWechatQrStatusText(continued, true)).toBe("正在完成扫码登录");
});

it.each<[WechatQrStatus, string]>([
  ["waiting", "等待手机确认"],
  ["confirmed", "手机已确认"],
  ["binding_required", "请验证并绑定企业微信"],
  ["consumed", "正在检查登录状态"],
  ["restart", "请重新扫码"],
])("renders the status reported by the stream when it reports %s", (status, label) => {
  const updated = wechatQrReducer(scan, { type: "status-changed", status });
  expect(getWechatQrStatusText(updated, false)).toBe(label);
  expect(getWechatQrStatusText(updated, true)).toBe("正在完成扫码登录");
});

it("keeps completion feedback until retry and gives the restart decision priority over stream status", () => {
  const confirmed = wechatQrReducer(scan, { type: "status-changed", status: "confirmed" });
  const failed = wechatQrReducer(confirmed, { type: "completion-feedback", error: "账号不可用" });
  const consumed = wechatQrReducer(failed, { type: "status-changed", status: "consumed" });
  expect(getWechatQrStatusText(consumed, false)).toBe("账号不可用");
  const retry = wechatQrReducer(consumed, { type: "completion-feedback" });
  expect(getWechatQrStatusText(retry, false)).toBe("正在检查登录状态");
  const renew = wechatQrReducer(retry, { type: "renew" });
  const lateStatus = wechatQrReducer(renew, { type: "status-changed", status: "confirmed" });
  expect(getWechatQrStatusText(lateStatus, false)).toBe("请重新扫码");
});

it("clears binding feedback on switching methods and starts a new scan with password binding", () => {
  const binding = wechatQrReducer(scan, { type: "status-changed", status: "binding_required" });
  const failed = wechatQrReducer(binding, { type: "binding-feedback", error: "账号不可用" });
  const sms = wechatQrReducer(failed, { type: "switch-binding-method" });
  expect(sms).toMatchObject({ binding: { method: "sms", error: undefined } });
  const sending = wechatQrReducer(sms, { type: "sms-send-started" });
  expect(sending).toMatchObject({ binding: { sendingSms: true } });
  const sent = wechatQrReducer(sending, { type: "sms-send-finished" });
  expect(sent).toMatchObject({ binding: { sendingSms: false } });

  const restarting = wechatQrReducer(sent, { type: "start" });
  const next = wechatQrReducer(restarting, {
    type: "request-created",
    request: { ...request, requestId: "b".repeat(48) },
  });
  expect(next).toMatchObject({ status: "waiting", binding: { method: "password", sendingSms: false } });
});
