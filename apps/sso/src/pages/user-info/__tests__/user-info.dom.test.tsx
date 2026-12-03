import * as navigation from "@sso/utils/navigation";
import { expect, it, vi } from "vitest";
import { screen } from "~sso/test/render";
import { registerSsoAppLifecycle, renderSsoApp } from "~sso/test/render-app";
import { registerMswLifecycle } from "~sso/test/setup-msw";

registerMswLifecycle();
registerSsoAppLifecycle();

it.each([
  undefined,
  "javascript:alert(1)",
  "JAVASCRIPT:alert(1)",
  "data:text/html,test",
  "//evil.example/",
  "https://evil.example/path",
  "http://user:pass@localhost:3000/",
])("uses browser history for an unavailable or unsafe return target %s", async (redirectUrl) => {
  const assign = vi.spyOn(navigation, "assignBrowserLocation").mockImplementation(() => {});
  const back = vi.spyOn(window.history, "go").mockImplementation(() => {});
  const query = new URLSearchParams(redirectUrl === undefined ? {} : { redirectUrl });
  const { user } = renderSsoApp(`/portal/userInfo?${query}`);

  await user.click(await screen.findByRole("button", { name: /返\s*回/u }));

  expect(back).toHaveBeenCalledExactlyOnceWith(-1);
  expect(assign).not.toHaveBeenCalled();
});

it.each(["/portal/home", "http://localhost:3000/portal/home"])(
  "navigates to the same-origin return target %s",
  async (redirectUrl) => {
    const assign = vi.spyOn(navigation, "assignBrowserLocation").mockImplementation(() => {});
    const back = vi.spyOn(window.history, "go").mockImplementation(() => {});
    const { user } = renderSsoApp(`/portal/userInfo?${new URLSearchParams({ redirectUrl })}`);

    await user.click(await screen.findByRole("button", { name: /返\s*回/u }));

    expect(assign).toHaveBeenCalledExactlyOnceWith("http://localhost:3000/portal/home");
    expect(back).not.toHaveBeenCalled();
  },
);
