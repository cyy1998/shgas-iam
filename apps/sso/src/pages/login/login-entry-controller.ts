import type { AuthCapabilities } from "@iam/contracts-auth";
import { APP_TITLE } from "@sso/constants/config";
import { fetchAuthCapabilities } from "@sso/services/auth-capabilities";
import { type LoginContinuation, type LoginEntry, loginContinuationQuery } from "@sso/services/login-continuation";
import { checkLoginPageGuard, type LoginPageGuardOutcome } from "@sso/services/login-page-guard";
import { replaceBrowserLocation } from "@sso/utils/navigation";

export type LoginGuardNoticeStatus = "checking" | "continuing" | "invalid_request" | "unavailable";

type LoginEntrySnapshot =
  | { status: "unsafe" }
  | { status: LoginGuardNoticeStatus }
  | { status: "login"; continuation: LoginContinuation; clientLabel: string; reauth: boolean; canWechatQr: boolean };

export type LoginEntryPort = {
  checkGuard(continuation: LoginContinuation, signal: AbortSignal): Promise<LoginPageGuardOutcome>;
  fetchCapabilities(signal: AbortSignal): Promise<AuthCapabilities>;
  replaceLocation(url: string): void;
  scheduleTimeout(callback: () => void, delayMs: number): () => void;
};

export function createBrowserLoginEntryPort(): LoginEntryPort {
  return {
    checkGuard: checkLoginPageGuard,
    fetchCapabilities: fetchAuthCapabilities,
    replaceLocation: replaceBrowserLocation,
    scheduleTimeout(callback, delayMs) {
      const timeout = globalThis.setTimeout(callback, delayMs);
      return () => globalThis.clearTimeout(timeout);
    },
  };
}

export type SubmissionAttempt = {
  isCurrent(): boolean;
  continueNow(): void;
};

export type SubmissionCoordinator = {
  isSubmitting(): boolean;
  run(operation: (attempt: SubmissionAttempt) => Promise<void>): Promise<boolean>;
  continueNow(): void;
  subscribe(listener: () => void): () => void;
};

const checking = { status: "checking" } as const;
const GUARD_TIMEOUT_MS = 10_000;

export function createLoginEntryController(entry: LoginEntry, port: LoginEntryPort) {
  const continuation: LoginContinuation | undefined = entry.kind === "ready" ? entry.continuation : undefined;
  const initialSnapshot: LoginEntrySnapshot =
    entry.kind === "unsafe"
      ? { status: "unsafe" }
      : entry.kind === "invalid"
        ? { status: "invalid_request" }
        : checking;
  let snapshot: LoginEntrySnapshot = initialSnapshot;
  let lifetime: AbortController | undefined;
  let stopGuard: (() => void) | undefined;
  let wechatQrEnabled = false;
  let verified = false;
  const listeners = new Set<() => void>();

  let submissionPhase: "idle" | "continuing" | { kind: "submitting" } = "idle";
  const submissionListeners = new Set<() => void>();

  function publishSubmission() {
    for (const listener of submissionListeners) listener();
  }

  function continueNow() {
    if (!lifetime || !continuation || submissionPhase === "continuing") return;
    submissionPhase = "continuing";
    publishSubmission();
    const path = continuation.protocol === "oidc" ? "/oidc/resume" : "/sso/resume";
    port.replaceLocation(`${path}?${loginContinuationQuery(continuation)}`);
  }

  const submission: SubmissionCoordinator = {
    isSubmitting: () => submissionPhase !== "idle",
    async run(operation) {
      if (!lifetime || submissionPhase !== "idle") return false;
      const attempt = { kind: "submitting" } as const;
      submissionPhase = attempt;
      const isCurrent = () => submissionPhase === attempt;
      try {
        publishSubmission();
        await operation({
          isCurrent,
          continueNow() {
            if (isCurrent()) continueNow();
          },
        });
        return true;
      } finally {
        if (submissionPhase === attempt) {
          submissionPhase = "idle";
          publishSubmission();
        }
      }
    },
    continueNow,
    subscribe(listener) {
      submissionListeners.add(listener);
      return () => submissionListeners.delete(listener);
    },
  };

  function publish(next: LoginEntrySnapshot) {
    if (snapshot === next) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  async function checkGuard(target: LoginContinuation) {
    publish(checking);
    const abort = new AbortController();
    const cancelTimeout = port.scheduleTimeout(() => {
      stop();
      publish({ status: "unavailable" });
    }, GUARD_TIMEOUT_MS);

    function stop() {
      stopGuard = undefined;
      cancelTimeout();
      abort.abort();
    }

    stopGuard = stop;
    let outcome: LoginPageGuardOutcome;
    try {
      outcome = await port.checkGuard(target, abort.signal);
    } catch {
      outcome = { status: "unavailable" };
    }
    if (abort.signal.aborted) return;
    stopGuard = undefined;
    cancelTimeout();

    if (outcome.status === "continue") {
      publish({ status: "continuing" });
      submission.continueNow();
    } else if (outcome.status === "login") {
      verified = outcome.verified;
      const { application, reauth } = outcome;
      publish({
        status: "login",
        continuation: target,
        reauth,
        clientLabel: application ? application.clientName.trim() || application.clientCode : APP_TITLE,
        canWechatQr: verified && wechatQrEnabled,
      });
    } else {
      publish(outcome);
    }
  }

  async function loadCapabilities(signal: AbortSignal) {
    try {
      const capabilities = await port.fetchCapabilities(signal);
      if (signal.aborted) return;
      wechatQrEnabled = capabilities.wechatQrEnabled;
    } catch {
      return;
    }
    if (snapshot.status === "login" && verified && wechatQrEnabled) publish({ ...snapshot, canWechatQr: true });
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      if (!continuation || lifetime) return;
      lifetime = new AbortController();
      void loadCapabilities(lifetime.signal);
      void checkGuard(continuation);
    },
    dispose() {
      if (!lifetime) return;
      lifetime.abort();
      lifetime = undefined;
      stopGuard?.();
      wechatQrEnabled = false;
      verified = false;
      submissionPhase = "idle";
      publish(initialSnapshot);
      publishSubmission();
    },
    retry() {
      if (continuation && lifetime && snapshot.status === "unavailable") void checkGuard(continuation);
    },
    submission,
  };
}
