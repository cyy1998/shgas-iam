import { login, mobileLogin } from "@sso/services/auth";
import { afterEach, describe, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn());
const createPasswordLoginCredential = vi.hoisted(() => vi.fn());

vi.mock("@sso/lib/request", () => ({
  request,
}));

vi.mock("@sso/lib/login-credential", () => ({
  createPasswordLoginCredential,
}));

describe("auth service", () => {
  afterEach(() => {
    request.mockReset();
    createPasswordLoginCredential.mockReset();
  });

  it("posts encrypted password login payload", async () => {
    createPasswordLoginCredential.mockResolvedValue("credential");

    await login({ username: "zhangsan", password: "secret", capToken: "cap-token" });

    expect(createPasswordLoginCredential).toHaveBeenCalledWith({
      username: "zhangsan",
      password: "secret",
    });
    expect(request).toHaveBeenCalledWith("/auth/login/password", {
      method: "POST",
      body: JSON.stringify({
        credential: "credential",
        capToken: "cap-token",
      }),
    });
  });

  it("posts mobile login payload as-is", () => {
    mobileLogin({ phoneNumber: "13800000000", code: "123456" });

    expect(request).toHaveBeenCalledWith("/auth/login/mobile", {
      method: "POST",
      body: JSON.stringify({
        phoneNumber: "13800000000",
        code: "123456",
      }),
    });
  });
});
