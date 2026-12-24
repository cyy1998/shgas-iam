import type { SessionDb } from "@backend/identity/session-kernel/postgres";
import type { Authentication, ContinuationOptions, loginInspection } from "./authentication-continuation";

export type LoginOptions = ContinuationOptions & { db: SessionDb };

type Browser = { browserBinding: string; globalSessionToken?: string };

export function createLoginContinuation<Saved extends { authentication: Authentication }>(
  inspect: (handle: string, browser: Browser) => Promise<ReturnType<typeof loginInspection<Saved>>>,
  bind: (handle: string, binding: string, saved: Saved, userSessionId: string, tx?: SessionDb) => Promise<boolean>,
  invalid: () => Error,
) {
  function completion(handle: string, binding: string, saved: Saved) {
    return async (userSessionId: string, tx?: SessionDb) => {
      if (!(await bind(handle, binding, saved, userSessionId, tx))) throw invalid();
    };
  }
  return {
    async prepareLogin(handle: string, browserBinding: string, globalSessionToken?: string) {
      const { saved, decision } = await inspect(handle, { browserBinding, globalSessionToken });
      if (saved.authentication.kind === "authenticated" && decision !== "login") throw invalid();
      return completion(handle, browserBinding, saved);
    },
    async inspectLoginContinuation(handle: string, browser: Browser) {
      const { decision, saved, login } = await inspect(handle, browser);
      if (decision !== "login") return { decision } as const;
      return { decision, ...login, complete: completion(handle, browser.browserBinding, saved) } as const;
    },
  };
}
