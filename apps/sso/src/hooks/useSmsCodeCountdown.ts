import { AuthErrorCode } from "@iam/contracts-auth";
import { ServiceError } from "@sso/utils/service-error";
import { useCallback, useEffect, useState } from "react";

const SMS_SOURCE_WAIT_CODES = new Set<string | number>([
  AuthErrorCode.SmsSourceLimit,
  AuthErrorCode.SmsSendRateLimited,
]);
const SMS_TARGET_WAIT_CODES = new Set<string | number>([
  AuthErrorCode.SmsCooldown,
  AuthErrorCode.SmsSendFailed,
  AuthErrorCode.SmsHourlyLimit,
  AuthErrorCode.SmsDailyLimit,
  AuthErrorCode.SmsActivationUnconfirmed,
]);

export function useSmsCodeCountdown(target = "") {
  const [sourceDeadline, setSourceDeadline] = useState(0);
  const [targetDeadlines, setTargetDeadlines] = useState(() => new Map<string, number>());
  const [now, setNow] = useState(Date.now);

  const deadline = Math.max(sourceDeadline, targetDeadlines.get(target) ?? 0);
  const countdown = Math.max(0, Math.ceil((deadline - Math.max(now, Date.now())) / 1000));
  const isCounting = countdown > 0;

  useEffect(() => {
    if (!isCounting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isCounting]);

  const startCountdown = useCallback(
    (seconds: number) => {
      const started = Date.now();
      setNow(started);
      setTargetDeadlines((current) => {
        const active = new Map([...current].filter(([, endsAt]) => endsAt > started));
        active.set(target, started + seconds * 1000);
        return active;
      });
    },
    [target],
  );

  const restoreCountdown = useCallback(
    (error: unknown) => {
      if (!(error instanceof ServiceError)) return;
      const { retryAfterSeconds } = error;
      if (retryAfterSeconds === undefined) return;
      if (SMS_SOURCE_WAIT_CODES.has(error.code)) {
        const started = Date.now();
        setNow(started);
        setSourceDeadline((current) => Math.max(current, started + retryAfterSeconds * 1000));
      } else if (SMS_TARGET_WAIT_CODES.has(error.code)) {
        startCountdown(retryAfterSeconds);
      }
    },
    [startCountdown],
  );

  return { countdown, isCounting, startCountdown, restoreCountdown };
}
