import { Buffer } from "node:buffer";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const CLIENT_SSO_SECRET_DEFAULT_OVERLAP_HOURS = 24;
export const CLIENT_SSO_SECRET_MIN_OVERLAP_HOURS = 1;
export const CLIENT_SSO_SECRET_MAX_OVERLAP_HOURS = 168;

export class ClientSsoSecretMigrationError extends Error {}

export type ClientSsoSecretSlot = "current" | "previous";
export type ClientSsoSecretPepperConfig = Readonly<{
  peppers: ReadonlyMap<string, Buffer>;
  activeKeyVersion: string;
}>;
export type StoredClientSsoSecretSlot = Readonly<{
  credentialId: string;
  slot: ClientSsoSecretSlot;
  digest: Buffer;
  pepperVersion: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}>;

export function generateClientSsoSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function computeClientSsoSecretDigest(pepper: Buffer, clientCode: string, secret: string): Buffer {
  return createHmac("sha256", pepper)
    .update(Buffer.from(`${clientCode}\0${secret}`, "utf8"))
    .digest();
}

function activePepper(config: ClientSsoSecretPepperConfig) {
  const pepper = config.peppers.get(config.activeKeyVersion);
  if (!pepper) throw new Error("Missing active client SSO secret pepper");
  return pepper;
}

export function hashClientSsoSecret(config: ClientSsoSecretPepperConfig, clientCode: string, secret: string) {
  return {
    digest: computeClientSsoSecretDigest(activePepper(config), clientCode, secret),
    pepperVersion: config.activeKeyVersion,
  };
}

const placeholderDigest = Buffer.alloc(32);

export function verifyClientSsoSecretSlots(
  config: ClientSsoSecretPepperConfig,
  clientCode: string,
  secret: string,
  slots: readonly StoredClientSsoSecretSlot[],
  now = new Date(),
): StoredClientSsoSecretSlot | null {
  const active = activePepper(config);
  function compare(slot: ClientSsoSecretSlot) {
    const stored = slots.find((entry) => entry.slot === slot);
    const pepper = stored && config.peppers.get(stored.pepperVersion);
    const expected = pepper && stored?.digest.length === 32 ? stored.digest : placeholderDigest;
    const digest = computeClientSsoSecretDigest(pepper ?? active, clientCode, secret);
    const matches = timingSafeEqual(digest, expected);
    return matches && expected !== placeholderDigest ? stored : null;
  }

  const current = compare("current");
  const previous = compare("previous");
  if (current?.revokedAt === null) return current;
  if (previous?.revokedAt === null && previous.expiresAt !== null && Date.parse(previous.expiresAt) > now.getTime()) {
    return previous;
  }
  return null;
}
