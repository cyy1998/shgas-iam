import { buildLoginRedirectUrl } from "@admin/domain/auth-redirect";
import { describe, expect, it, vi } from "vitest";
import { restoreLoginRedirectState } from "../auth";

describe("admin auth URL helpers", () => {
  it("restores the same-path query/hash after the trusted callback", () => {
    const authorizeUrl = new URL(
      buildLoginRedirectUrl("http://localhost:8001/iam-admin/users?tab=启用#details"),
      "http://localhost:8001",
    );
    const callbackUrl = new URL(authorizeUrl.searchParams.get("redirectUrl") ?? "");
    callbackUrl.searchParams.set("state", authorizeUrl.searchParams.get("state") ?? "");
    const replaceState = vi.fn();
    const browserHistory = {
      state: { callback: true },
      replaceState,
    };
    const eventTarget = { dispatchEvent: vi.fn() };

    expect(restoreLoginRedirectState(callbackUrl.toString(), browserHistory, eventTarget)).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(
      browserHistory.state,
      "",
      "/iam-admin/users?tab=%E5%90%AF%E7%94%A8#details",
    );
    expect(eventTarget.dispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "popstate",
        state: browserHistory.state,
      }),
    );
  });

  it("never restores a state value as a cross-origin destination", () => {
    const replaceState = vi.fn();
    const browserHistory = { state: null, replaceState };
    const eventTarget = { dispatchEvent: vi.fn() };

    for (const state of [
      "iam-first-party-navigation:v1:https://evil.example/",
      "iam-first-party-navigation:v1://evil.example/",
      "opaque-client-state",
    ]) {
      const callbackUrl = new URL("http://localhost:8001/iam-admin/users");
      callbackUrl.searchParams.set("state", state);
      expect(restoreLoginRedirectState(callbackUrl.toString(), browserHistory, eventTarget)).toBe(false);
    }
    expect(replaceState).not.toHaveBeenCalled();
    expect(eventTarget.dispatchEvent).not.toHaveBeenCalled();
  });
});
