import { render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("shows configured links only for the current browser origin", async () => {
  vi.stubEnv(
    "IAM_SSO_WEB_UNSAFE_ENTRY_TIPS_JSON",
    JSON.stringify({
      [window.location.origin]: [
        { label: "Example App", url: "https://app.example/sign-in" },
        { label: "Example Reports", url: "https://reports.example/" },
      ],
      "https://other-entry.example": [{ label: "Other App", url: "https://other-app.example/" }],
    }),
  );
  const { UnsafeEntryNotice } = await import("../_components/UnsafeEntryNotice");

  render(<UnsafeEntryNotice />);

  expect(screen.getByRole("link", { name: "Example App" })).toHaveAttribute("href", "https://app.example/sign-in");
  expect(screen.getByRole("link", { name: "Example Reports" })).toHaveAttribute("href", "https://reports.example/");
  expect(screen.getAllByRole("link")).toHaveLength(2);
});

it.each([
  { input: "unconfigured", value: undefined },
  { input: "invalid", value: "{" },
  {
    input: "for another origin",
    value: '{"https://other-entry.example":[{"label":"Other App","url":"https://other-app.example/"}]}',
  },
])("keeps the warning without links when tips are $input", async ({ value }) => {
  vi.stubEnv("IAM_SSO_WEB_UNSAFE_ENTRY_TIPS_JSON", value);
  const { UnsafeEntryNotice } = await import("../_components/UnsafeEntryNotice");

  render(<UnsafeEntryNotice />);

  expect(screen.getByText("登录地址校验未通过")).toBeVisible();
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
});
