import { describe, expect, mock, test } from "bun:test";
import { restoreFirstPartySsoBrowserNavigation, splitFirstPartySsoNavigation } from "../first-party-navigation";

class TestPopStateEvent {
  constructor(
    readonly type: "popstate",
    readonly init: { readonly state: unknown },
  ) {}
}

describe("first-party Custom SSO navigation", () => {
  test.each([undefined, "legacy-session"])("restores the same-path query and hash with token=%j", (token) => {
    const navigation = splitFirstPartySsoNavigation("https://iam.example.com/portal/users?tab=enabled#details");
    const callback = new URL(navigation.redirectUrl);
    if (token !== undefined) callback.searchParams.set("token", token);
    callback.searchParams.set("state", navigation.state!);
    const replaceState = mock(() => undefined);
    const dispatchEvent = mock(() => undefined);
    const historyState = { callback: true };

    expect(
      restoreFirstPartySsoBrowserNavigation(
        callback.toString(),
        { replaceState, state: historyState },
        { dispatchEvent },
        TestPopStateEvent,
      ),
    ).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(historyState, "", "/portal/users?tab=enabled#details");
    expect(dispatchEvent).toHaveBeenCalledWith(new TestPopStateEvent("popstate", { state: historyState }));
  });

  test.each([
    ["/portal/users", "https://evil.example/"],
    ["/portal/users", "iam-first-party-navigation:v1://evil.example/"],
    ["/portal/users", "iam-first-party-navigation:v1:?tab=enabled\r\ninvalid"],
    ["//evil.example/", "iam-first-party-navigation:v1:#details"],
  ])("preserves browser history for invalid state or path %s %s", (path, state) => {
    const replaceState = mock(() => undefined);
    const dispatchEvent = mock(() => undefined);

    expect(
      restoreFirstPartySsoBrowserNavigation(
        `https://iam.example.com${path}?${new URLSearchParams({ state })}`,
        { replaceState, state: null },
        { dispatchEvent },
        TestPopStateEvent,
      ),
    ).toBe(false);
    expect(replaceState).not.toHaveBeenCalled();
    expect(dispatchEvent).not.toHaveBeenCalled();
  });
});
