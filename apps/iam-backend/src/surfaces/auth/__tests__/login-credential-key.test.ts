import { describe, expect, test } from "bun:test";
import { deriveLoginCredentialKey } from "../login-credential-key";

describe("deriveLoginCredentialKey", () => {
  test("derives only the active public key during rotation", () => {
    const key = deriveLoginCredentialKey({
      activeKid: "current",
      privateKeysByKid: {
        previous: "ab".repeat(32),
        current: "319b4e59ca80d7b4cc35955b63da4edf1ed51772ec8f33c0a4f769dda7b9fc65",
      },
    });
    expect(key).toEqual({
      kid: "current",
      alg: "SM2-SM4-CBC",
      publicKey:
        "04112ddd8854e8262db2520bba112535844884c03348a45fcf4ee0f9a967979be52bd46caf43be697ae557ed2e4fa5b4dca8d2dbfa08c0f2f710c0f61591bb17dc",
    });
  });

  test("rejects an absent active key", () => {
    expect(() => deriveLoginCredentialKey({ activeKid: "missing", privateKeysByKid: {} })).toThrow("PRIVATE_KEYS_JSON");
  });

  test.each(["ab".repeat(31), "zz".repeat(32)])("rejects a malformed private key", (key) => {
    expect(() => deriveLoginCredentialKey({ activeKid: "current", privateKeysByKid: { current: key } })).toThrow(
      "64 位十六进制",
    );
  });
});
