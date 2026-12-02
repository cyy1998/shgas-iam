import { ApiErrorCode } from "@iam/contracts";
import { ServiceError } from "@sso/lib/request";
import { useCallback, useEffect, useRef, useState } from "react";

const DEFAULT_COUNTDOWN_SECONDS = 60;
const SMS_WAIT_CODES = new Set<string | number>([
  ApiErrorCode.SmsCooldown,
  ApiErrorCode.SmsSourceLimit,
  ApiErrorCode.SmsSendRateLimited,
  ApiErrorCode.SmsSendFailed,
  ApiErrorCode.SmsHourlyLimit,
  ApiErrorCode.SmsDailyLimit,
  ApiErrorCode.SmsActivationUnconfirmed,
]);

export function useSmsCodeCountdown() {
  const [countdown, setCountdown] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const clearTimer = useCallback(() => {
    if (!timerRef.current) return;
    clearInterval(timerRef.current);
    timerRef.current = null;
  }, []);

  const startCountdown = useCallback(
    (seconds = DEFAULT_COUNTDOWN_SECONDS) => {
      clearTimer();

      if (seconds <= 0) {
        setCountdown(0);
        return;
      }

      const deadline = Date.now() + seconds * 1000;
      setCountdown(seconds);
      timerRef.current = setInterval(() => {
        const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
        setCountdown(remaining);
        if (remaining === 0) clearTimer();
      }, 1000);
    },
    [clearTimer],
  );

  useEffect(() => clearTimer, [clearTimer]);

  const restoreCountdown = useCallback(
    (error: unknown) => {
      if (error instanceof ServiceError && SMS_WAIT_CODES.has(error.code) && error.retryAfterSeconds !== undefined) {
        startCountdown(error.retryAfterSeconds);
      }
    },
    [startCountdown],
  );

  return {
    countdown,
    isCounting: countdown > 0,
    startCountdown,
    restoreCountdown,
  };
}
