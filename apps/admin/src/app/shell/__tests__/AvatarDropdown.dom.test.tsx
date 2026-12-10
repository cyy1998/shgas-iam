import { afterEach, expect, it, vi } from "vitest";
import { render, screen } from "~admin/test/render";

afterEach(() => {
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
});

it("uses the configured Portal URL for the profile link and its menu item", async () => {
  vi.stubEnv("IAM_ADMIN_WEB_PORTAL_USER_INFO_URL", "/iam-admin/#configured-profile");
  const { default: AvatarDropdown } = await import("../AvatarDropdown");
  window.history.replaceState(null, "", "/iam-admin/");

  const { user } = render(
    <AvatarDropdown>
      <button type="button">账号菜单</button>
    </AvatarDropdown>,
  );
  await user.hover(screen.getByRole("button", { name: "账号菜单" }));

  expect(await screen.findByRole("link", { name: "个人信息" })).toHaveAttribute(
    "href",
    "/iam-admin/#configured-profile",
  );
  await user.click(screen.getByRole("menuitem", { name: /个人信息/ }));
  expect(window.location.hash).toBe("#configured-profile");
});
