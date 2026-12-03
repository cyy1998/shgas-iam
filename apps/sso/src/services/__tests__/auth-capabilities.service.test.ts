import { fetchAuthCapabilities } from "@sso/services/auth-capabilities";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.restoreAllMocks());

it.each([{ wechatQrEnabled: true }, { data: { wechatQrEnabled: true } }])(
  "reads authentication capabilities from %j",
  async (body) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(body));
    const { signal } = new AbortController();

    const capabilities = await fetchAuthCapabilities(signal);

    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/iam/auth/capabilities", {
      credentials: "same-origin",
      signal,
    });
    expect(capabilities).toEqual({ wechatQrEnabled: true });
  },
);

it.each([
  ["an unsuccessful HTTP status", Response.json({ wechatQrEnabled: true }, { status: 503 })],
  ["invalid JSON", new Response("{")],
  ["an invalid schema", Response.json({ data: { wechatQrEnabled: "true" } })],
])("disables WeCom QR for %s", async (_scenario, response) => {
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response);

  expect(await fetchAuthCapabilities()).toEqual({ wechatQrEnabled: false });
});

it("disables WeCom QR after a network error", async () => {
  vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("Failed to fetch"));

  expect(await fetchAuthCapabilities()).toEqual({ wechatQrEnabled: false });
});

it("disables WeCom QR if the request is aborted before the response is used", async () => {
  const controller = new AbortController();
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ wechatQrEnabled: true }));

  const result = fetchAuthCapabilities(controller.signal);
  controller.abort();

  expect(await result).toEqual({ wechatQrEnabled: false });
});
