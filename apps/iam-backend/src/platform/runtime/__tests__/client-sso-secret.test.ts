import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import {
  computeClientSsoSecretDigest,
  generateClientSsoSecret,
  hashClientSsoSecret,
  type StoredClientSsoSecretSlot,
  verifyClientSsoSecretSlots,
} from "../client-sso-secret";

const active = Buffer.alloc(32, 0xab);
const retired = Buffer.alloc(32, 0xcd);
const config = {
  peppers: new Map([
    ["v1", retired],
    ["v2", active],
  ]),
  activeKeyVersion: "v2",
};
const now = new Date("2026-01-02T00:00:00Z");
const current: StoredClientSsoSecretSlot = {
  credentialId: "one",
  slot: "current",
  digest: computeClientSsoSecretDigest(active, "client", "secret"),
  pepperVersion: "v2",
  createdAt: "2026-01-01T12:00:00Z",
  revokedAt: null,
  expiresAt: null,
  lastUsedAt: null,
};
const previous: StoredClientSsoSecretSlot = {
  ...current,
  credentialId: "two",
  slot: "previous",
  digest: computeClientSsoSecretDigest(retired, "client", "old"),
  pepperVersion: "v1",
  expiresAt: "2026-01-02T00:00:01Z",
};

test("generates 32 random bytes encoded as unpadded base64url", () => {
  const secret = generateClientSsoSecret();
  expect(secret).toMatch(/^[\w-]{43}$/u);
  expect(generateClientSsoSecret()).not.toBe(secret);
});

test("hashes client code, NUL and secret with the active HMAC-SHA-256 key", () => {
  const { digest, pepperVersion } = hashClientSsoSecret(config, "client", "secret");
  expect(pepperVersion).toBe("v2");
  expect(digest.toString("hex")).toBe("fee7bb25f364771c4cb3424d23d227a53a6a9d506814bab88e89fcc8d864d517");
  expect(() => hashClientSsoSecret({ ...config, activeKeyVersion: "missing" }, "client", "secret")).toThrow();
});

test("verification binds the client and returns the exact slot even when keys differ", () => {
  const slots = [previous, current];
  expect(verifyClientSsoSecretSlots(config, "client", "secret", slots, now)).toBe(current);
  expect(verifyClientSsoSecretSlots(config, "client", "old", slots, now)).toBe(previous);
  expect(verifyClientSsoSecretSlots(config, "client", "old", [previous], now)).toBe(previous);
  expect(verifyClientSsoSecretSlots(config, "client", "secret", [current], now)).toBe(current);
  expect(verifyClientSsoSecretSlots(config, "other", "secret", slots, now)).toBeNull();
  expect(verifyClientSsoSecretSlots(config, "client", "secret", [], now)).toBeNull();
  expect(verifyClientSsoSecretSlots(config, "client", "invalid", slots, now)).toBeNull();
});

test("unknown peppers and malformed digests never match or mask a valid other slot", () => {
  for (const slot of [
    { ...current, pepperVersion: "unknown" },
    { ...current, digest: Buffer.alloc(0) },
  ]) {
    expect(verifyClientSsoSecretSlots(config, "client", "secret", [slot, previous], now)).toBeNull();
    expect(verifyClientSsoSecretSlots(config, "client", "old", [slot, previous], now)).toBe(previous);
  }
});

test("revocation is immediate and previous needs a strictly future expiry", () => {
  const revokedAt = now.toISOString();
  const slots = [
    { ...current, revokedAt },
    { ...previous, revokedAt },
  ];
  expect(verifyClientSsoSecretSlots(config, "client", "secret", slots, now)).toBeNull();
  expect(verifyClientSsoSecretSlots(config, "client", "old", slots, now)).toBeNull();
  for (const expiresAt of [null, revokedAt, previous.createdAt]) {
    expect(verifyClientSsoSecretSlots(config, "client", "old", [{ ...previous, expiresAt }], now)).toBeNull();
  }
});
