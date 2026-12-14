import type { LoginContinuation } from "@sso/domain/login-continuation";
import type { SubmissionCoordinator } from "@sso/domain/login-entry-controller";
import { createWechatQrController, type WechatQrEffectsPort } from "@sso/domain/wechat-qr-controller";
import { useHumanVerification } from "@sso/features/human-verification/useHumanVerification";
import { useSmsCodeCountdown } from "@sso/hooks/useSmsCodeCountdown";
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { createBrowserWechatQrTransport } from "../wechat-qr-browser-transport";

export function useWechatQr(active: boolean, continuation: LoginContinuation, submission: SubmissionCoordinator) {
  const { verify, cancel, captcha } = useHumanVerification();
  const { countdown, isCounting, startCountdown, restoreCountdown } = useSmsCodeCountdown();
  const effects: WechatQrEffectsPort = {
    verifyHuman: verify,
    cancelHumanVerification: cancel,
    isSmsCounting: () => isCounting,
    startSmsCountdown: startCountdown,
    restoreSmsCountdown: restoreCountdown,
  };
  const latest = useRef(effects);
  useLayoutEffect(() => {
    latest.current = effects;
  });

  const controller = useMemo(
    () =>
      createWechatQrController(
        createBrowserWechatQrTransport(continuation),
        {
          verifyHuman: (action, operation) => latest.current.verifyHuman(action, operation),
          cancelHumanVerification: () => latest.current.cancelHumanVerification(),
          isSmsCounting: () => latest.current.isSmsCounting(),
          startSmsCountdown: (seconds) => latest.current.startSmsCountdown(seconds),
          restoreSmsCountdown: (error) => latest.current.restoreSmsCountdown(error),
        },
        submission,
      ),
    [continuation, submission],
  );
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  useLayoutEffect(() => {
    controller.connect();
    return controller.dispose;
  }, [controller]);
  useLayoutEffect(() => controller.setActive(active), [active, controller]);
  return { ...snapshot, countdown, captcha, controller };
}
