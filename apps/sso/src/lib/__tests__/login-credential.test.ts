import { decryptLoginCredential } from "@iam/contracts-auth/login-credential";
import { ServiceError } from "@sso/domain/service-error";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loginCredentialKey, loginCredentialPrivateKeys } from "~sso/test/mocks/fixtures";
import { createPasswordLoginCredential, resetLoginCredentialKeyCache } from "../login-credential";

const input = { username: "zhangsan", password: "raw-secret" };

function keyResponse() {
  return Response.json({ code: 200, message: "success", data: loginCredentialKey });
}

describe("createPasswordLoginCredential", () => {
  afterEach(() => {
    resetLoginCredentialKeyCache();
    vi.restoreAllMocks();
  });

  it("shares a pending and resolved public key but encrypts each submission separately", async () => {
    const pending = Promise.withResolvers<Response>();
    const fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(pending.promise);
    const first = createPasswordLoginCredential(input);
    const second = createPasswordLoginCredential({ ...input, username: "lisi" });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/iam/auth/login-credential-key", expect.anything());

    pending.resolve(keyResponse());
    expect(decryptLoginCredential(await first, loginCredentialPrivateKeys).payload).toMatchObject(input);
    expect(decryptLoginCredential(await second, loginCredentialPrivateKeys).payload.username).toBe("lisi");
    expect(await createPasswordLoginCredential(input)).not.toBe(await first);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["an invalid algorithm", Response.json({ code: 200, data: { ...loginCredentialKey, alg: "unsupported" } })],
    ["invalid JSON", new Response("{")],
    [
      "an invalid SM2 point",
      Response.json({ code: 200, data: { ...loginCredentialKey, publicKey: `04${"0".repeat(128)}` } }),
    ],
  ])("returns a retryable ServiceError for %s", async (_scenario, response) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response).mockResolvedValueOnce(keyResponse());
    await expect(createPasswordLoginCredential(input)).rejects.toBeInstanceOf(ServiceError);
    await expect(createPasswordLoginCredential(input)).resolves.toEqual(expect.any(String));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("retries after a network failure and preserves HTTP errors without redirecting", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(Response.json({ code: 401, message: "拒绝访问" }, { status: 401 }))
      .mockResolvedValueOnce(keyResponse());

    await expect(createPasswordLoginCredential(input)).rejects.toBeInstanceOf(ServiceError);
    await expect(createPasswordLoginCredential(input)).rejects.toMatchObject({ code: 401, message: "拒绝访问" });
    await expect(createPasswordLoginCredential(input)).resolves.toEqual(expect.any(String));
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps the new key if a previous page's request fails after reset", async () => {
    const previous = Promise.withResolvers<Response>();
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(keyResponse());
    const first = createPasswordLoginCredential(input);
    resetLoginCredentialKeyCache();
    await createPasswordLoginCredential(input);
    previous.reject(new TypeError("offline"));
    await expect(first).rejects.toBeInstanceOf(ServiceError);
    await createPasswordLoginCredential(input);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
