import { useLoginRedirect } from "@sso/pages/login/_hooks/useLoginRedirect";
import * as navigation from "@sso/utils/navigation";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "~sso/test/render";

describe("useLoginRedirect", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["oidc", "/oidc/resume", "oidcReturn"],
    ["custom_sso", "/sso/resume", "ssoReturn"],
  ] as const)("resumes %s by replacing the browser location", (protocol, pathname, parameter) => {
    const replace = vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
    const handle = "a".repeat(43);
    const { result } = renderHook(() => useLoginRedirect({ protocol, handle }));

    act(() => result.current());

    expect(replace).toHaveBeenCalledExactlyOnceWith(`${pathname}?${parameter}=${handle}`);
  });
});
