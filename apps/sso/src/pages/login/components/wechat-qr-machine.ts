import type { WechatQrRequest, WechatQrStatus } from "@iam/contracts-auth";

type Scan = {
  request: WechatQrRequest;
  status: WechatQrStatus;
  completionError?: string;
  binding: { method: "password" | "sms"; error?: string; sendingSms: boolean };
};

export type WechatQrState = { kind: "idle" | "starting" | "start-failed" } | (Scan & { kind: "scan" | "renew" });

type WechatQrAction =
  | { type: "start" }
  | { type: "start-failed" }
  | { type: "start-continued" }
  | { type: "request-created"; request: WechatQrRequest }
  | { type: "status-changed"; status: WechatQrStatus }
  | { type: "renew" }
  | { type: "completion-feedback"; error?: string }
  | { type: "binding-feedback"; error?: string }
  | { type: "switch-binding-method" }
  | { type: "sms-send-started" }
  | { type: "sms-send-finished" };

export const initialWechatQrState: WechatQrState = { kind: "idle" };

export function wechatQrReducer(state: WechatQrState, action: WechatQrAction): WechatQrState {
  switch (action.type) {
    case "start":
      return { kind: "starting" };
    case "start-failed":
      return { kind: "start-failed" };
    case "start-continued":
      return initialWechatQrState;
    case "request-created":
      return {
        kind: "scan",
        request: action.request,
        status: "waiting",
        binding: { method: "password", sendingSms: false },
      };
  }

  if (!("request" in state)) return state;
  switch (action.type) {
    case "status-changed":
      return { ...state, status: action.status };
    case "renew":
      return { ...state, kind: "renew", completionError: undefined };
    case "completion-feedback":
      return { ...state, completionError: action.error };
    case "binding-feedback":
      return { ...state, binding: { ...state.binding, error: action.error } };
    case "switch-binding-method":
      return {
        ...state,
        binding: {
          ...state.binding,
          error: undefined,
          method: state.binding.method === "password" ? "sms" : "password",
        },
      };
    case "sms-send-started":
      return { ...state, binding: { ...state.binding, error: undefined, sendingSms: true } };
    case "sms-send-finished":
      return { ...state, binding: { ...state.binding, sendingSms: false } };
  }
}

const statusText: Record<WechatQrStatus, string> = {
  waiting: "等待手机确认",
  confirmed: "手机已确认",
  binding_required: "请验证并绑定企业微信",
  consumed: "正在检查登录状态",
  restart: "请重新扫码",
};

export function getWechatQrStatusText(state: WechatQrState, submitting: boolean): string {
  if (state.kind === "starting") return "正在生成二维码";
  if (submitting) return "正在完成扫码登录";
  if (state.kind === "start-failed") return "无法生成二维码，请重试";
  if (state.kind === "renew") return statusText.restart;
  if (state.kind === "scan") return state.completionError || statusText[state.status];
  return "";
}
