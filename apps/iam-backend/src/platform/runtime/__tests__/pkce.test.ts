import { expect, test } from "bun:test";
import { computePkceS256Challenge, isValidPkceS256Challenge, isValidPkceVerifier, verifyPkceS256 } from "../pkce";

const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

test("computes and verifies the RFC 7636 S256 example", () => {
  expect(computePkceS256Challenge(verifier)).toBe(challenge);
  expect(verifyPkceS256(verifier, challenge)).toBe(true);
  expect(verifyPkceS256(verifier, `a${challenge.slice(1)}`)).toBe(false);
  expect(verifyPkceS256(verifier, challenge.slice(1))).toBe(false);
  expect(verifyPkceS256("short", computePkceS256Challenge("short"))).toBe(false);
});

test.each([`${"A".repeat(37)}a0._~-`, "z".repeat(128)])(
  "accepts unreserved values within the length bounds",
  (value) => {
    expect(isValidPkceVerifier(value)).toBe(true);
  },
);

test.each(["a".repeat(42), "a".repeat(129), ...["+", "/", "=", "\n", "é"].map((char) => `${verifier}${char}`)])(
  "rejects invalid PKCE values",
  (value) => {
    expect(isValidPkceVerifier(value)).toBe(false);
  },
);

test("S256 challenges use exactly 43 unpadded Base64URL characters", () => {
  expect(isValidPkceS256Challenge(challenge)).toBe(true);
  for (const value of [
    challenge.slice(1),
    `${challenge}a`,
    `${challenge}=`,
    `${challenge}\n`,
    `${challenge.slice(1)}.`,
    `${challenge.slice(1)}~`,
  ]) {
    expect(isValidPkceS256Challenge(value)).toBe(false);
  }
});
