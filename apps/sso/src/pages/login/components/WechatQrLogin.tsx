import { useHumanVerification } from "@sso/features/human-verification/useHumanVerification";
import { useSmsCodeCountdown } from "@sso/hooks/useSmsCodeCountdown";
import type { LoginContinuation } from "@sso/services/login-continuation";
import {
  bindWechatQrPassword,
  bindWechatQrSms,
  completeWechatQr,
  sendWechatQrSms,
  startWechatQr,
  subscribeWechatQr,
} from "@sso/services/wechat-qr";
import { HumanVerificationCancelled, ServiceError } from "@sso/utils/service-error";
import { Button, QRCode } from "antd";
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";

import type { PasswordLoginValues } from "./PasswordLoginForm";
import type { SmsLoginValues } from "./SmsLoginForm";
import { WechatBindingPasswordForm } from "./WechatBindingPasswordForm";
import { WechatBindingSmsForm } from "./WechatBindingSmsForm";
import { getWechatQrStatusText, initialWechatQrState, wechatQrReducer } from "./wechat-qr-machine";

export function WechatQrLogin({
  active,
  continuation,
  onContinue,
  submitting,
  beginSubmission,
  endSubmission,
}: {
  active: boolean;
  continuation: LoginContinuation;
  onContinue: () => void;
  submitting: boolean;
  beginSubmission: () => boolean;
  endSubmission: () => void;
}) {
  const [state, dispatch] = useReducer(wechatQrReducer, initialWechatQrState);
  const scan = state.kind === "scan" ? state : undefined;
  const request = scan?.request;
  const status = scan?.status;
  const loading = state.kind === "starting";
  const [sendingSms, setSendingSms] = useState(false);
  const { countdown, isCounting, startCountdown, restoreCountdown } = useSmsCodeCountdown();
  const { verify, captcha, cancel } = useHumanVerification();
  const pending = useRef<AbortController | null>(null);
  const completing = useRef(false);
  const attempted = useRef(false);
  const attemptedCompletion = useRef<string | null>(null);
  const displayed = useRef(false);
  const sending = useRef(false);

  useLayoutEffect(() => {
    displayed.current = active;
    return () => {
      displayed.current = false;
    };
  }, [active]);

  const start = useCallback(async () => {
    if (!displayed.current || pending.current || completing.current || sending.current || !beginSubmission()) return;
    attempted.current = true;
    dispatch({ type: "start" });
    const abort = new AbortController();
    pending.current = abort;
    try {
      const result = await startWechatQr(continuation, abort.signal);
      if (abort.signal.aborted) return;
      if (result.decision === "continue") {
        onContinue();
        dispatch({ type: "start-continued" });
        return;
      }
      dispatch({ type: "request-created", request: result });
    } catch {
      if (!abort.signal.aborted) dispatch({ type: "start-failed" });
    } finally {
      if (pending.current === abort) pending.current = null;
      endSubmission();
    }
  }, [beginSubmission, continuation, endSubmission, onContinue]);

  const complete = useCallback(async () => {
    if (!displayed.current || pending.current || !request || !beginSubmission()) return;
    completing.current = true;
    attemptedCompletion.current = request.requestId;
    dispatch({ type: "completion-feedback" });
    try {
      let result: Awaited<ReturnType<typeof completeWechatQr>>;
      try {
        result = await completeWechatQr(continuation, request.requestId);
      } catch (error) {
        if (error instanceof ServiceError || !displayed.current) throw error;
        // The request may have taken effect before the connection failed. Retry against current cookies and state.
        result = await completeWechatQr(continuation, request.requestId);
      }
      if (!displayed.current) return;
      if (result.decision === "continue") onContinue();
      if (result.decision === "restart") dispatch({ type: "renew" });
    } catch (error) {
      if (displayed.current) {
        dispatch({
          type: "completion-feedback",
          error: error instanceof ServiceError ? error.message : "暂时无法完成扫码登录，请重试",
        });
      }
    } finally {
      completing.current = false;
      endSubmission();
    }
  }, [beginSubmission, continuation, endSubmission, onContinue, request]);

  async function recoverBindingOutcome(requestId: string) {
    const recovered = await completeWechatQr(continuation, requestId);
    if (recovered.decision === "pending") {
      dispatch({ type: "binding-feedback", error: "暂时无法确认绑定结果，请重试" });
    }
    return recovered;
  }

  async function submitBinding(
    operation: (requestId: string) => Promise<Awaited<ReturnType<typeof bindWechatQrPassword>>>,
  ) {
    if (!displayed.current || !request || sending.current || !beginSubmission()) return;
    dispatch({ type: "binding-feedback" });
    try {
      let result: Awaited<ReturnType<typeof bindWechatQrPassword>>;
      try {
        result = await operation(request.requestId);
      } catch (error) {
        if (error instanceof ServiceError || error instanceof HumanVerificationCancelled || !displayed.current)
          throw error;
        result = await recoverBindingOutcome(request.requestId);
      }
      if (!displayed.current) return;
      if (result.decision === "continue") {
        attemptedCompletion.current = request.requestId;
        onContinue();
      }
      if (result.decision === "restart") dispatch({ type: "renew" });
    } catch (error) {
      if (displayed.current && !(error instanceof HumanVerificationCancelled)) {
        dispatch({
          type: "binding-feedback",
          error: error instanceof ServiceError ? error.message : "暂时无法验证并绑定企业微信，请重试",
        });
      }
    } finally {
      endSubmission();
    }
  }

  function bindPassword(values: PasswordLoginValues) {
    return submitBinding((requestId) =>
      verify("wechatBindingPassword", (capToken, imageCaptchaProof) =>
        bindWechatQrPassword(continuation, requestId, {
          username: values.username.trim(),
          password: values.password,
          capToken,
          imageCaptchaProof,
        }),
      ),
    );
  }

  function bindSms(values: SmsLoginValues) {
    return submitBinding((requestId) =>
      verify("wechatBindingSmsVerify", (capToken, imageCaptchaProof) =>
        bindWechatQrSms(continuation, requestId, {
          phoneNumber: values.phoneNumber,
          code: values.code,
          capToken,
          imageCaptchaProof,
        }),
      ),
    );
  }

  async function sendSms(phoneNumber: string) {
    if (!displayed.current || !request || sending.current || submitting || isCounting) return;
    sending.current = true;
    setSendingSms(true);
    dispatch({ type: "binding-feedback" });
    try {
      const result = await verify("wechatBindingSmsSend", (capToken, imageCaptchaProof) =>
        sendWechatQrSms(continuation, request.requestId, { phoneNumber, capToken, imageCaptchaProof }),
      );
      if (result.decision === "sent") startCountdown(result.retryAfterSeconds);
      if (!displayed.current) return;
      if (result.decision === "restart") dispatch({ type: "renew" });
    } catch (error) {
      restoreCountdown(error);
      if (displayed.current && !(error instanceof HumanVerificationCancelled)) {
        dispatch({
          type: "binding-feedback",
          error: error instanceof ServiceError ? error.message : "暂时无法确认短信是否已发送，请检查短信",
        });
      }
    } finally {
      sending.current = false;
      setSendingSms(false);
    }
  }

  function clearBindingFeedback() {
    cancel();
    dispatch({ type: "binding-feedback" });
  }

  useEffect(() => {
    if (!active || status !== "binding_required") cancel();
  }, [active, cancel, status]);

  useEffect(
    () => () => {
      pending.current?.abort();
      pending.current = null;
      attempted.current = false;
    },
    [],
  );
  useEffect(() => {
    if (!active || submitting || attempted.current) return;
    void start();
  }, [active, start, submitting]);
  useEffect(() => {
    if (!request) return;
    let current = true;
    const stop = subscribeWechatQr(continuation, request.requestId, (next) => {
      if (current) dispatch({ type: "status-changed", status: next });
    });
    return () => {
      current = false;
      stop();
    };
  }, [continuation, request]);
  useEffect(() => {
    if (
      active &&
      request &&
      !submitting &&
      attemptedCompletion.current !== request.requestId &&
      (status === "confirmed" || status === "consumed")
    ) {
      void complete();
    }
  }, [active, complete, request, status, submitting]);

  if (!active) return null;

  return (
    <div className="wechat-qr-login">
      {state.kind === "scan" && state.status === "waiting" && (
        <>
          <a
            className="wechat-qr-code"
            href={state.request.mobileUrl}
            aria-label="企业微信扫码链接"
            onClick={(event) => event.preventDefault()}
          >
            <QRCode value={state.request.mobileUrl} type="svg" size={216} marginSize={4} bordered={false} />
          </a>
          <p className="wechat-qr-instructions">
            使用 <strong>企业微信</strong> 扫描二维码
          </p>
        </>
      )}
      <p className="wechat-qr-status" role="status">
        {getWechatQrStatusText(state, submitting)}
      </p>
      {state.kind === "scan" && state.status === "binding_required" && (
        <div className="wechat-qr-binding" key={state.request.requestId}>
          <p>验证您的 IAM 账号后，将绑定企业微信并继续登录。</p>
          <Button
            type="link"
            disabled={submitting || sendingSms}
            onClick={() => {
              cancel();
              dispatch({ type: "switch-binding-method" });
            }}
          >
            {state.binding.method === "password" ? "使用短信验证" : "使用密码验证"}
          </Button>
          {state.binding.method === "password" ? (
            <WechatBindingPasswordForm
              submitting={submitting}
              captcha={captcha}
              error={state.binding.error}
              onChange={clearBindingFeedback}
              onSubmit={bindPassword}
            />
          ) : (
            <WechatBindingSmsForm
              countdown={countdown}
              sending={sendingSms}
              submitting={submitting}
              captcha={captcha}
              error={state.binding.error}
              onChange={clearBindingFeedback}
              onSend={sendSms}
              onSubmit={bindSms}
            />
          )}
        </div>
      )}
      {state.kind === "scan" && state.completionError && (
        <Button disabled={loading || submitting} onClick={() => void complete()}>
          重试登录
        </Button>
      )}
      <Button type="text" disabled={loading || submitting || sendingSms} onClick={() => void start()}>
        重新生成二维码
      </Button>
    </div>
  );
}
