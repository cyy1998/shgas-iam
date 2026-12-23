import type { LoginContinuation } from "@sso/domain/login-continuation";
import type { SubmissionCoordinator } from "@sso/domain/login-entry-controller";
import { getWechatQrStatusText } from "@sso/domain/wechat-qr-controller";
import { Button, QRCode } from "antd";
import { useWechatQr } from "../hooks/useWechatQr";
import { WechatBindingPasswordForm } from "./WechatBindingPasswordForm";
import { WechatBindingSmsForm } from "./WechatBindingSmsForm";

export function WechatQrLogin({
  active,
  submitting,
  continuation,
  submission,
}: {
  active: boolean;
  submitting: boolean;
  continuation: LoginContinuation;
  submission: SubmissionCoordinator;
}) {
  const { state, sendingSms, countdown, captcha, controller } = useWechatQr(active, continuation, submission);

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
          <Button type="link" disabled={submitting || sendingSms} onClick={controller.switchBindingMethod}>
            {state.binding.method === "password" ? "使用短信验证" : "使用密码验证"}
          </Button>
          {state.binding.method === "password" ? (
            <WechatBindingPasswordForm
              submitting={submitting}
              captcha={captcha}
              error={state.binding.error}
              onChange={controller.clearBindingFeedback}
              onSubmit={controller.bindPassword}
            />
          ) : (
            <WechatBindingSmsForm
              countdown={countdown}
              sending={sendingSms}
              submitting={submitting}
              captcha={captcha}
              error={state.binding.error}
              onChange={controller.clearBindingFeedback}
              onSend={controller.sendSms}
              onSubmit={controller.bindSms}
            />
          )}
        </div>
      )}
      {state.kind === "scan" && typeof state.completion === "object" && state.completion.error && (
        <Button disabled={submitting} onClick={() => void controller.retryCompletion()}>
          重试登录
        </Button>
      )}
      <Button type="text" disabled={submitting || sendingSms} onClick={() => void controller.start()}>
        重新生成二维码
      </Button>
    </div>
  );
}
