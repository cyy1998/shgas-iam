import { smsCooldown } from "@sso/domain/sms-countdown";
import { useCallback, useEffect, useState } from "react";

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
      const cooldown = smsCooldown(error);
      if (!cooldown) return;
      if (cooldown.scope === "target") {
        startCountdown(cooldown.seconds);
        return;
      }
      const started = Date.now();
      setNow(started);
      setSourceDeadline((current) => Math.max(current, started + cooldown.seconds * 1000));
    },
    [startCountdown],
  );

  return { countdown, isCounting, startCountdown, restoreCountdown };
}
