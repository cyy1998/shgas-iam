import { Buffer } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";

export const PKCE_VALUE_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/u;

export const PKCE_S256_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export function isValidPkceS256Challenge(challenge: string): boolean {
  return PKCE_S256_CHALLENGE_PATTERN.test(challenge);
}

export function isValidPkceVerifier(verifier: string): boolean {
  return PKCE_VALUE_PATTERN.test(verifier);
}

export function computePkceS256Challenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!isValidPkceVerifier(verifier)) return false;
  const expected = Buffer.from(computePkceS256Challenge(verifier));
  const provided = Buffer.from(challenge);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}
