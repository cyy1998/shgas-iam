import { expect, test } from "bun:test";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { captureRejection } from "@iam/test-support/assertions";
import { createOidcSigningKeys, OidcSigningKeyConfigurationError } from "../signing";
import { signingKeys, verifySignedLogoutToken } from "../testing/signing";

test("OIDC signing rejects public-only or duplicate-kid configuration and supports current-only", () => {
  const current = signingKeys("one");
  const signer = createOidcSigningKeys({ currentJwkJson: current });
  expect(signer.jwks().keys).toHaveLength(1);
  expect(() => createOidcSigningKeys({ currentJwkJson: current, previousJwkJson: current })).toThrow(
    OidcSigningKeyConfigurationError,
  );
  expect(() => createOidcSigningKeys({ currentJwkJson: JSON.stringify(signer.jwks().keys[0]) })).toThrow(
    OidcSigningKeyConfigurationError,
  );
});

test("OIDC logout verifies a signed sid, accepts legacy hints, and rejects empty sids", async () => {
  const keys = createOidcSigningKeys({ currentJwkJson: signingKeys("current") });
  const claims = { iss: "https://iam.example/oidc", aud: "rp", sub: "subject", exp: 1, iat: 0 };
  const hint = { clientId: claims.aud, subjectIdentifier: claims.sub };
  const verify = async (extra: Record<string, string>) =>
    keys.verifyLogoutHint(await keys.sign({ ...claims, ...extra }), claims.iss);
  expect(await verify({})).toStrictEqual(hint);
  expect(await verify({ sid: "session" })).toStrictEqual({ ...hint, sid: "session" });
  expect(await captureRejection(verify({ sid: "" }))).toBeInstanceOf(Error);
});

test("signs a typed, nonce-free Logout Token with the current key and exact logout event", async () => {
  const keys = createOidcSigningKeys({ currentJwkJson: signingKeys("current"), previousJwkJson: signingKeys("old") });
  const base = { iss: "https://iam.example/oidc", aud: "rp", iat: 42, jti: "id" };
  const [current] = keys.jwks().keys;
  if (!current) throw new Error("Expected a published signing key");
  const key = createPublicKey({ key: current, format: "jwk" });
  for (const identity of [{ sub: "subject" }, { sid: "session" }, { sub: "subject", sid: "session" }]) {
    const token = await keys.signLogoutToken({ ...base, ...identity });
    const [header = "", payload = "", signature = ""] = token.split(".");
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toStrictEqual({
      alg: "RS256",
      kid: "current",
      typ: "logout+jwt",
    });
    expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toStrictEqual({
      ...base,
      ...identity,
      exp: 162,
      events: { "http://schemas.openid.net/event/backchannel-logout": {} },
    });
    expect(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, "base64url"))).toBe(
      true,
    );
    expect(await captureRejection(keys.verifyLogoutHint(token, base.iss))).toBeInstanceOf(Error);
  }
  for (const invalid of [
    {},
    { sid: "" },
    { sub: "" },
    { sub: "subject", nonce: "bad" },
    { sub: "subject", exp: 999 },
  ]) {
    expect(await captureRejection(keys.signLogoutToken({ ...base, ...invalid }))).toBeInstanceOf(Error);
  }
});

test("RP requires exp and rejects signed Logout Tokens at and after expiry", async () => {
  const keys = createOidcSigningKeys({ currentJwkJson: signingKeys() });
  const { keys: publicKeys } = keys.jwks();
  const token = await keys.signLogoutToken({ iss: "issuer", aud: "rp", sub: "subject", iat: 42, jti: "id" });
  const { exp, ...claims } = verifySignedLogoutToken(token, publicKeys, 161);
  expect(exp).toBe(162);
  expect(() => verifySignedLogoutToken(token, publicKeys, 162)).toThrow();
  expect(() => verifySignedLogoutToken(token, publicKeys, 163)).toThrow();
  const missing = await keys.sign(claims, { typ: "logout+jwt" });
  expect(() => verifySignedLogoutToken(missing, publicKeys, 161)).toThrow();
});

test("valid ID Token claims cannot override a logout type or an events claim", async () => {
  const keys = createOidcSigningKeys({ currentJwkJson: signingKeys() });
  const claims = { iss: "issuer", aud: "rp", sub: "subject", iat: 1, exp: 2 };
  for (const token of [
    await keys.sign(claims, { typ: "logout+jwt" }),
    await keys.sign({ ...claims, events: {} }),
    await keys.sign({ ...claims, events: null }),
  ]) {
    expect(await captureRejection(keys.verifyLogoutHint(token, claims.iss))).toBeInstanceOf(Error);
  }
});

test("logout accepts omitted typ in legacy ID Tokens but rejects unrelated token types", async () => {
  const currentJwkJson = signingKeys("current");
  const keys = createOidcSigningKeys({ currentJwkJson });
  const key = createPrivateKey({ key: JSON.parse(currentJwkJson), format: "jwk" });
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = encode({ iss: "issuer", aud: "rp", sub: "subject", iat: 1, exp: 2 });
  function hint(typ?: string) {
    const input = `${encode({ alg: "RS256", kid: "current", typ })}.${payload}`;
    const signature = sign("RSA-SHA256", Buffer.from(input), key).toString("base64url");
    return keys.verifyLogoutHint(`${input}.${signature}`, "issuer");
  }
  expect(await hint()).toEqual({ clientId: "rp", subjectIdentifier: "subject" });
  expect(await captureRejection(hint("at+jwt"))).toBeInstanceOf(Error);
});
