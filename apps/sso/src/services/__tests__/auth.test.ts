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

  it("rejects unknown password decisions and binding suggestions from SMS login", async () => {
    createPasswordLoginCredential.mockResolvedValue("credential");
    request.mockResolvedValueOnce({ nextStep: "unexpected" });
    await expect(login({ username: "zhangsan", password: "secret" })).rejects.toThrow();

    request.mockResolvedValueOnce({ nextStep: "suggest_mobile_binding" });
    await expect(mobileLogin({ phoneNumber: "13800000000", code: "123456" })).rejects.toThrow();
  });

  it("strips legacy session fields from both login responses", async () => {
    createPasswordLoginCredential.mockResolvedValue("credential");
    request.mockResolvedValue({ token: "session", isMobileSet: false, nextStep: "continue" });
    await expect(login({ username: "zhangsan", password: "secret" })).resolves.toEqual({ nextStep: "continue" });
    await expect(mobileLogin({ phoneNumber: "13800000000", code: "123456" })).resolves.toEqual({
      nextStep: "continue",
    });
  });

  it("posts encrypted password login payload", async () => {
    createPasswordLoginCredential.mockResolvedValue("credential");

    const result = { nextStep: "suggest_mobile_binding" };
    request.mockResolvedValue(result);
    await expect(login({ username: "zhangsan", password: "secret", capToken: "cap-token" })).resolves.toEqual(result);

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

  it("posts mobile login payload as-is", async () => {
    const result = { nextStep: "continue" };
    request.mockResolvedValue(result);
    await expect(mobileLogin({ phoneNumber: "13800000000", code: "123456" })).resolves.toEqual(result);

    expect(request).toHaveBeenCalledWith("/auth/login/mobile", {
      method: "POST",
      body: JSON.stringify({
        phoneNumber: "13800000000",
        code: "123456",
      }),
    });
  });
});
