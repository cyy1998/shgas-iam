import type { LoginContinuation } from "@sso/services/login-continuation";
import { checkLoginPageGuard, type LoginPageGuardOutcome } from "@sso/services/login-page-guard";
import { useCallback, useEffect, useState } from "react";

type GuardState = { status: "checking" | "continuing" } | Exclude<LoginPageGuardOutcome, { status: "continue" }>;

export type LoginPageGuardStatus = GuardState["status"];

const GUARD_TIMEOUT_MS = 10_000;
const checking: GuardState = { status: "checking" };

export function useLoginPageGuard(continuation: LoginContinuation | null, redirectAfterLogin: () => void) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    continuation: LoginContinuation;
    attempt: number;
    state: GuardState;
  }>();
  const state = result?.continuation === continuation && result.attempt === attempt ? result.state : checking;

  useEffect(() => {
    if (!continuation) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      controller.abort();
      setResult({ continuation, attempt, state: { status: "unavailable" } });
    }, GUARD_TIMEOUT_MS);

    void checkLoginPageGuard(continuation, controller.signal).then((outcome) => {
      window.clearTimeout(timeout);
      if (controller.signal.aborted) return;
      setResult({ continuation, attempt, state: outcome.status === "continue" ? { status: "continuing" } : outcome });
    });

    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [attempt, continuation]);

  useEffect(() => {
    if (state.status === "continuing") redirectAfterLogin();
  }, [redirectAfterLogin, state.status]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { ...state, retry };
}
