import * as navigation from "@sso/utils/navigation";
import { expect, it, vi } from "vitest";
import { screen } from "~sso/test/render";
import { registerSsoAppLifecycle, renderSsoApp } from "~sso/test/render-app";
import { registerMswLifecycle } from "~sso/test/setup-msw";

registerMswLifecycle();
registerSsoAppLifecycle();

it("returns to a different port through SSO, preserving the full business URL", async () => {
  const assign = vi.spyOn(navigation, "assignBrowserLocation").mockImplementation(() => {});
  const redirectUrl = "http://localhost:18000/data-platform/report?tab=a%2Bb&year=2026#details";
  const query = new URLSearchParams({ client: "gds", redirectUrl });
  const { user } = renderSsoApp(`/portal/userInfo?${query}`);

  await user.click(await screen.findByRole("button", { name: /返\s*回/u }, { timeout: 5000 }));

  expect(assign).toHaveBeenCalledExactlyOnceWith(
    `/sso/authorize?client=gds&redirectUrl=${encodeURIComponent(redirectUrl)}`,
  );
});

it.each([
  { redirectUrl: undefined, returns: false },
  { redirectUrl: "javascript:alert(1)", returns: false },
  { redirectUrl: "JAVASCRIPT:alert(1)", returns: false },
  { redirectUrl: "data:text/html,test", returns: false },
  { redirectUrl: "//evil.example/", returns: false },
  { redirectUrl: "https://evil.example/path", returns: false },
  { redirectUrl: "http://user:pass@localhost:3000/", returns: false },
  { redirectUrl: "/portal/home", returns: true },
  { redirectUrl: "http://localhost:3000/portal/home", returns: true },
])("uses safe return navigation for $redirectUrl", async ({ redirectUrl, returns }) => {
  const assign = vi.spyOn(navigation, "assignBrowserLocation").mockImplementation(() => {});
  const back = vi.spyOn(window.history, "go").mockImplementation(() => {});
  const query = new URLSearchParams(redirectUrl === undefined ? {} : { redirectUrl });
  const { user } = renderSsoApp(`/portal/userInfo?${query}`);
  await user.click(await screen.findByRole("button", { name: /返\s*回/u }, { timeout: 5000 }));
  if (returns) {
    expect(assign).toHaveBeenCalledExactlyOnceWith("http://localhost:3000/portal/home");
    expect(back).not.toHaveBeenCalled();
  } else {
    expect(back).toHaveBeenCalledExactlyOnceWith(-1);
    expect(assign).not.toHaveBeenCalled();
  }
});
