import { mobileSet, passwordChange, sendMobileBindingCode } from "@sso/services/account";
import { HttpResponse, http } from "msw";
import { expect, test, vi } from "vitest";
import { server } from "~sso/test/mocks/server";
import { registerMswLifecycle } from "~sso/test/setup-msw";

vi.mock("@sso/constants/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sso/constants/config")>()),
  API_PREFIX: "http://localhost/api/iam",
  SSO_CLIENT_CODE: "custom-portal",
}));

registerMswLifecycle();

test("submits the password change as an authenticated account request", async () => {
  let submitted: unknown;
  server.use(
    http.post("*/api/iam/auth/account/password", async ({ request }) => {
      expect(request.headers.get("Client")).toBe("custom-portal");
      expect(request.credentials).toBe("include");
      submitted = await request.json();
      return HttpResponse.json({ code: 200, data: true });
    }),
  );

  await passwordChange({ oldPassword: "old-password", newPassword: "new-password" });
  expect(submitted).toEqual({ oldPassword: "old-password", newPassword: "new-password" });
});

const phoneNumber = "13800138000";

test.each([
  { path: "/auth/account/mobile/send-code", submit: () => sendMobileBindingCode(phoneNumber) },
  { path: "/auth/account/mobile", submit: () => mobileSet({ phoneNumber, code: "123456" }) },
])("sends the configured Client header to $path", async ({ path, submit }) => {
  let client: string | null | undefined;
  server.use(
    http.post(`*/api/iam${path}`, ({ request }) => {
      client = request.headers.get("Client");
      return HttpResponse.json({ code: 200, data: { retryAfterSeconds: 60 } });
    }),
  );

  await submit();

  expect(client).toBe("custom-portal");
});
