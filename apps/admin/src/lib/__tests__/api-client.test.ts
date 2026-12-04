import { adminRpcFetch } from "@admin/lib/api-client";
import { redirectToLogin } from "@admin/utils/auth";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@admin/utils/auth", () => ({ redirectToLogin: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const url = "http://localhost/api/iam/rpc/admin.user.search";

it("starts login on 401 and leaves the caller pending during navigation", async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 401 })));
  vi.stubGlobal("fetch", fetch);
  const settled = vi.fn();
  void adminRpcFetch(url, { headers: { "X-Trace": "test" } }).then(settled, settled);

  await vi.waitFor(() => expect(redirectToLogin).toHaveBeenCalledTimes(1));
  expect(fetch).toHaveBeenCalledExactlyOnceWith(url, {
    credentials: "include",
    headers: { Client: "iam-admin", "X-Trace": "test" },
  });
  expect(settled).not.toHaveBeenCalled();
});

it("passes other failures to the caller", async () => {
  const response = new Response(null, { status: 403 });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(response)),
  );
  expect(await adminRpcFetch(url)).toBe(response);
  expect(redirectToLogin).not.toHaveBeenCalled();
});
