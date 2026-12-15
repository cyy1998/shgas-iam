import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import {
  createLoginCredential,
  decryptLoginCredential,
  LOGIN_CREDENTIAL_ALG,
  LOGIN_CREDENTIAL_PREFIX,
  LoginCredentialError,
  LoginCredentialKeyDescriptorSchema,
} from "../login-credential";

const KEY_PAIR = {
  privateKey: "319b4e59ca80d7b4cc35955b63da4edf1ed51772ec8f33c0a4f769dda7b9fc65",
  publicKey:
    "04112ddd8854e8262db2520bba112535844884c03348a45fcf4ee0f9a967979be52bd46caf43be697ae557ed2e4fa5b4dca8d2dbfa08c0f2f710c0f61591bb17dc",
};

const FIXED_INPUT = {
  username: "138550",
  password: "1234",
  kid: "2026-05-primary",
  publicKey: KEY_PAIR.publicKey,
  now: 1_780_000_000_000,
  nonce: "fixed-login-nonce-0001",
  encKey: "0123456789abcdeffedcba9876543210",
  macKey: "00112233445566778899aabbccddeeff",
  iv: "fedcba98765432100123456789abcdef",
};

describe("login credential key descriptor", () => {
  const key = { kid: FIXED_INPUT.kid, alg: "SM2-SM4-CBC", publicKey: KEY_PAIR.publicKey } as const;

  test("accepts the uncompressed SM2 public key", () => {
    expect(LoginCredentialKeyDescriptorSchema.parse(key)).toEqual(key);
  });

  test.each([
    { kid: "" },
    { kid: " " },
    { alg: "SM2-SM3" },
    { publicKey: key.publicKey.slice(0, -2) },
    { publicKey: `03${key.publicKey.slice(2)}` },
    { publicKey: `04${"g".repeat(128)}` },
  ])("rejects invalid key fields %j", (fields) => {
    expect(LoginCredentialKeyDescriptorSchema.safeParse({ ...key, ...fields }).success).toBe(false);
  });
});

describe("login credential protocol", () => {
  test("does not expose login plaintext in the wire envelope", () => {
    const input = {
      ...FIXED_INPUT,
      username: "plaintext-username-sentinel",
      password: "plaintext-password-sentinel",
    };
    const credential = createLoginCredential(input);
    const [, encodedEnvelope] = credential.split(".");
    if (!encodedEnvelope) throw new Error("Expected an encoded envelope");
    const envelope = Buffer.from(encodedEnvelope, "base64url").toString("utf8");
    for (const plaintext of [input.username, input.password]) {
      expect(credential).not.toContain(plaintext);
      expect(envelope).not.toContain(plaintext);
    }
    expect(
      decryptLoginCredential(credential, {
        [input.kid]: KEY_PAIR.privateKey,
      }).payload,
    ).toMatchObject({ username: input.username, password: input.password });
  });

  test("creates a SM login credential that decrypts to password login payload", () => {
    const credential = createLoginCredential(FIXED_INPUT);

    expect(credential.startsWith(`${LOGIN_CREDENTIAL_PREFIX}.`)).toBe(true);

    const parsed = decryptLoginCredential(credential, {
      [FIXED_INPUT.kid]: KEY_PAIR.privateKey,
    });

    expect(parsed).toEqual({
      kid: FIXED_INPUT.kid,
      alg: LOGIN_CREDENTIAL_ALG,
      payload: {
        v: 1,
        typ: "password-login",
        username: FIXED_INPUT.username,
        password: FIXED_INPUT.password,
        ts: FIXED_INPUT.now,
        nonce: FIXED_INPUT.nonce,
      },
    });
  });

  test("rejects unknown key id", () => {
    const credential = createLoginCredential(FIXED_INPUT);

    expect(() => decryptLoginCredential(credential, {})).toThrow(LoginCredentialError);
  });

  test("rejects a key id inherited from the private key record's prototype", () => {
    const { kid } = FIXED_INPUT;
    const inheritedKeys = Object.create({ [kid]: KEY_PAIR.privateKey }) as Record<string, string>;
    const credential = createLoginCredential(FIXED_INPUT);

    expect(() => decryptLoginCredential(credential, inheritedKeys)).toThrow(LoginCredentialError);
  });

  const keys = { [FIXED_INPUT.kid]: KEY_PAIR.privateKey };
  const credential = createLoginCredential(FIXED_INPUT);

  test.each([
    { v: 2 },
    { alg: "unsupported" },
    { kid: "another-key-id" },
    ...["ek", "iv", "ct", "tag"].map((field) => ({ field })),
  ])("rejects a changed envelope field %j", (change) => {
    const [prefix, encodedEnvelope] = credential.split(".");
    if (!encodedEnvelope) throw new Error("Expected an encoded envelope");
    const envelope: Record<string, unknown> = JSON.parse(Buffer.from(encodedEnvelope, "base64url").toString("utf8"));
    let modified: Record<string, unknown> = change;
    if ("field" in change && change.field) {
      const value = envelope[change.field];
      if (typeof value !== "string") throw new Error(`Expected envelope field ${change.field}`);
      const alternate = value.replace(/^./u, (char) => (char === "A" ? "B" : "A"));
      modified = { [change.field]: alternate };
    }
    const tampered = `${prefix}.${Buffer.from(JSON.stringify({ ...envelope, ...modified }), "utf8").toString("base64url")}`;
    expect(() => decryptLoginCredential(tampered, { ...keys, "another-key-id": KEY_PAIR.privateKey })).toThrow(
      LoginCredentialError,
    );
  });

  test("preserves the WeChat binding purpose and QR request ID in the decrypted payload", () => {
    const requestId = "ab".repeat(24);
    const binding = createLoginCredential({ ...FIXED_INPUT, wechatQrRequestId: requestId });

    expect(decryptLoginCredential(binding, keys).payload).toMatchObject({
      typ: "wechat-binding-password",
      requestId,
      username: FIXED_INPUT.username,
      password: FIXED_INPUT.password,
    });
  });

  test("rejects malformed credential text", () => {
    expect(() =>
      decryptLoginCredential("not-a-credential", {
        [FIXED_INPUT.kid]: KEY_PAIR.privateKey,
      }),
    ).toThrow(LoginCredentialError);
  });
});
