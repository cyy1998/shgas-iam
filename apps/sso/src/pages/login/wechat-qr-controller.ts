import type { WechatQrRequest, WechatQrStatus } from "@iam/contracts-auth";
import type { LoginContinuation } from "@sso/services/login-continuation";
import {
  bindWechatQrPassword,
  bindWechatQrSms,
  completeWechatQr,
  sendWechatQrSms,
  startWechatQr,
  subscribeWechatQr,
} from "@sso/services/wechat-qr";
import type { HumanVerificationAction } from "@sso/types/api";
import { HumanVerificationCancelled, ServiceError } from "@sso/utils/service-error";
import type { SubmissionCoordinator } from "./login-entry-controller";

type PasswordValues = { username: string; password: string };
type SmsValues = { phoneNumber: string; code: string };
type VerificationProof = { capToken?: string; imageCaptchaProof?: string };
type Completion = { decision: "continue" | "restart" | "pending" };

export type WechatQrTransport = {
  start(signal: AbortSignal): Promise<WechatQrRequest | { decision: "continue" }>;
  complete(requestId: string): Promise<Completion>;
  bindPassword(requestId: string, values: PasswordValues & VerificationProof): Promise<Completion>;
  bindSms(requestId: string, values: SmsValues & VerificationProof): Promise<Completion>;
  sendSms(
    requestId: string,
    values: Pick<SmsValues, "phoneNumber"> & VerificationProof,
  ): Promise<{ decision: "sent"; retryAfterSeconds: number } | { decision: "restart" | "pending" }>;
  subscribe(requestId: string, onStatus: (status: WechatQrStatus) => void): () => void;
};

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

export type WechatQrEffectsPort = {
  verifyHuman<T>(
    action: Extract<HumanVerificationAction, `wechatBinding${string}`>,
    operation: (capToken?: string, imageCaptchaProof?: string) => Promise<T>,
  ): Promise<T>;
  cancelHumanVerification(): void;
  isSmsCounting(): boolean;
  startSmsCountdown(seconds: number): void;
  restoreSmsCountdown(error: unknown): void;
};

type ScanState = {
  kind: "scan";
  request: WechatQrRequest;
  status: Exclude<WechatQrStatus, "restart">;
  completion: "unattempted" | "attempted" | { error: string };
  binding: { method: "password" | "sms"; error?: string };
};

type WechatQrState = { kind: "idle" | "starting" | "start-failed" | "renew" } | ScanState;

const idle = { kind: "idle" } as const;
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
  if (state.kind === "scan")
    return (typeof state.completion === "object" && state.completion.error) || statusText[state.status];
  return "";
}

export function createWechatQrController(
  transport: WechatQrTransport,
  effects: WechatQrEffectsPort,
  submission: SubmissionCoordinator,
) {
  const listeners = new Set<() => void>();
  let state: WechatQrState = idle;
  let stopSubmission: (() => void) | undefined;
  let active = false;
  let pendingStart: AbortController | undefined;
  let stream: { close?: () => void } | undefined;
  let sending: symbol | undefined;
  let snapshot: { state: WechatQrState; submitting: boolean; sendingSms: boolean } = {
    state,
    submitting: submission.isSubmitting(),
    sendingSms: false,
  };

  function publish() {
    const submitting = submission.isSubmitting();
    const sendingSms = sending !== undefined;
    if (snapshot.state === state && snapshot.submitting === submitting && snapshot.sendingSms === sendingSms) return;
    snapshot = { state, submitting, sendingSms };
    for (const listener of listeners) listener();
  }

  function closeStream() {
    const current = stream;
    stream = undefined;
    current?.close?.();
  }

  function cancelPendingStart() {
    pendingStart?.abort();
    pendingStart = undefined;
  }

  function isCurrentScan(request: WechatQrRequest) {
    return state.kind === "scan" && state.request === request;
  }

  function bindingScan(): ScanState | undefined {
    return state.kind === "scan" && state.status === "binding_required" ? state : undefined;
  }

  function setState(next: WechatQrState) {
    const wasBinding = active && bindingScan();
    state = next;
    if (next.kind !== "scan") closeStream();
    if (wasBinding && !bindingScan()) effects.cancelHumanVerification();
    publish();
  }

  function updateScan(request: WechatQrRequest, update: (scan: ScanState) => ScanState) {
    if (state.kind === "scan" && state.request === request) setState(update(state));
  }

  function setBindingError(request: WechatQrRequest, error?: string) {
    updateScan(request, (scan) => ({ ...scan, binding: { ...scan.binding, error } }));
  }

  function reevaluate() {
    if (!active || submission.isSubmitting()) return;
    if (state.kind === "idle") void start();
    if (
      state.kind === "scan" &&
      state.completion === "unattempted" &&
      (state.status === "confirmed" || state.status === "consumed")
    ) {
      void complete(state);
    }
  }

  function openStream(request: WechatQrRequest) {
    if (!isCurrentScan(request)) return;
    const current: NonNullable<typeof stream> = {};
    stream = current;
    const close = transport.subscribe(request.requestId, (status) => {
      if (stream !== current || state.kind !== "scan") return;
      if (status === "restart") {
        setState({ kind: "renew" });
        return;
      }
      if (status === "consumed") closeStream();
      setState({ ...state, status });
      reevaluate();
    });
    if (stream === current) current.close = close;
    else close();
  }

  async function start() {
    if (!active || sending) return;
    await submission.run(async ({ isCurrent, continueNow }) => {
      const abort = new AbortController();
      pendingStart = abort;
      let onAbort = () => {};
      const interrupted = new Promise<void>((resolve) => {
        onAbort = resolve;
      });
      abort.signal.addEventListener("abort", onAbort, { once: true });
      try {
        setState({ kind: "starting" });
        if (abort.signal.aborted) return;
        const result = await Promise.race([transport.start(abort.signal), interrupted]);
        if (!result || abort.signal.aborted || !active || !isCurrent()) return;
        if (result.decision === "continue") {
          setState(idle);
          continueNow();
          return;
        }
        setState({
          kind: "scan",
          request: result,
          status: "waiting",
          completion: "unattempted",
          binding: { method: "password" },
        });
        openStream(result);
      } catch {
        if (!abort.signal.aborted && active && isCurrent()) setState({ kind: "start-failed" });
      } finally {
        abort.signal.removeEventListener("abort", onAbort);
        if (pendingStart === abort) pendingStart = undefined;
      }
    });
  }

  async function complete(scan: ScanState) {
    if (!active) return;
    const { request } = scan;
    await submission.run(async ({ isCurrent, continueNow }) => {
      updateScan(request, (current) => ({ ...current, completion: "attempted" }));
      try {
        let result: Completion;
        try {
          result = await transport.complete(request.requestId);
        } catch (error) {
          if (error instanceof ServiceError || !active || !isCurrentScan(request)) throw error;
          result = await transport.complete(request.requestId);
        }
        if (!isCurrent() || !isCurrentScan(request)) return;
        if (result.decision === "restart") {
          setState({ kind: "renew" });
          return;
        }
        if (!active) {
          updateScan(request, (current) => ({ ...current, completion: "unattempted" }));
          return;
        }
        if (result.decision === "continue") continueNow();
      } catch (error) {
        if (!isCurrent() || !isCurrentScan(request)) return;
        if (!active) {
          updateScan(request, (current) => ({ ...current, completion: "unattempted" }));
          return;
        }
        const message = error instanceof ServiceError ? error.message : "暂时无法完成扫码登录，请重试";
        updateScan(request, (current) => ({ ...current, completion: { error: message } }));
      }
    });
  }

  async function submitBinding(operation: (requestId: string) => Promise<Completion>) {
    const scan = bindingScan();
    if (!active || !scan || sending) return;
    const { request } = scan;
    await submission.run(async ({ isCurrent, continueNow }) => {
      setBindingError(request);
      try {
        let result: Completion;
        try {
          result = await operation(request.requestId);
        } catch (error) {
          if (error instanceof ServiceError || !active || !isCurrentScan(request)) throw error;
          result = await transport.complete(request.requestId);
          if (active && isCurrentScan(request) && result.decision === "pending") {
            setBindingError(request, "暂时无法确认绑定结果，请重试");
          }
        }
        if (!isCurrent() || !isCurrentScan(request)) return;
        if (result.decision === "restart") {
          setState({ kind: "renew" });
          return;
        }
        if (!active) return;
        if (result.decision === "continue") {
          updateScan(request, (current) => ({ ...current, completion: "attempted" }));
          continueNow();
        }
      } catch (error) {
        if (active && isCurrent() && isCurrentScan(request) && !(error instanceof HumanVerificationCancelled)) {
          setBindingError(
            request,
            error instanceof ServiceError ? error.message : "暂时无法验证并绑定企业微信，请重试",
          );
        }
      }
    });
  }

  async function sendSms(phoneNumber: string) {
    const scan = bindingScan();
    if (!active || !scan || sending || submission.isSubmitting() || effects.isSmsCounting()) return;
    const { request } = scan;
    const attempt = Symbol();
    sending = attempt;
    setBindingError(request);
    try {
      const result = await effects.verifyHuman("wechatBindingSmsSend", (capToken, imageCaptchaProof) =>
        transport.sendSms(request.requestId, { phoneNumber, capToken, imageCaptchaProof }),
      );
      if (sending !== attempt) return;
      if (result.decision === "sent") effects.startSmsCountdown(result.retryAfterSeconds);
      if (result.decision === "restart" && isCurrentScan(request)) setState({ kind: "renew" });
    } catch (error) {
      if (sending !== attempt) return;
      effects.restoreSmsCountdown(error);
      if (active && isCurrentScan(request) && !(error instanceof HumanVerificationCancelled)) {
        setBindingError(
          request,
          error instanceof ServiceError ? error.message : "暂时无法确认短信是否已发送，请检查短信",
        );
      }
    } finally {
      if (sending === attempt) {
        sending = undefined;
        publish();
      }
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    connect() {
      if (stopSubmission) return;
      stopSubmission = submission.subscribe(() => {
        publish();
        reevaluate();
      });
      publish();
    },
    dispose() {
      stopSubmission?.();
      stopSubmission = undefined;
      active = false;
      cancelPendingStart();
      sending = undefined;
      effects.cancelHumanVerification();
      setState(idle);
    },
    setActive(nextActive: boolean) {
      if (!stopSubmission || nextActive === active) return;
      active = nextActive;
      if (!active) {
        effects.cancelHumanVerification();
        cancelPendingStart();
        if (state.kind === "starting") setState(idle);
      }
      reevaluate();
    },
    start,
    retryCompletion() {
      if (state.kind === "scan" && typeof state.completion === "object") return complete(state);
    },
    bindPassword({ username, password }: PasswordValues) {
      return submitBinding((id) =>
        effects.verifyHuman("wechatBindingPassword", (capToken, imageCaptchaProof) =>
          transport.bindPassword(id, { username: username.trim(), password, capToken, imageCaptchaProof }),
        ),
      );
    },
    bindSms(values: SmsValues) {
      return submitBinding((id) =>
        effects.verifyHuman("wechatBindingSmsVerify", (capToken, imageCaptchaProof) =>
          transport.bindSms(id, { ...values, capToken, imageCaptchaProof }),
        ),
      );
    },
    sendSms,
    clearBindingFeedback() {
      const scan = bindingScan();
      if (!active || !scan) return;
      effects.cancelHumanVerification();
      setBindingError(scan.request);
    },
    switchBindingMethod() {
      const scan = bindingScan();
      if (!active || !scan || sending || submission.isSubmitting()) return;
      effects.cancelHumanVerification();
      setState({ ...scan, binding: { method: scan.binding.method === "password" ? "sms" : "password" } });
    },
  };
}
