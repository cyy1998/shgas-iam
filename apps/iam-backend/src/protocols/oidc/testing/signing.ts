import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";

export function signingKeys(kid = "current") {
  return JSON.stringify({
    ...generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" }),
    kid,
    alg: "RS256",
    use: "sig",
  });
}

export function verifySignedLogoutToken(token: string, keys: (JsonWebKey & { kid: string })[], nowSeconds: number) {
  const [header, payload, signature, extra] = token.split(".");
  if (!header || !payload || !signature || extra !== undefined) throw new Error("Expected a signed Logout Token");
  const meta = JSON.parse(Buffer.from(header, "base64url").toString());
  if (meta.alg !== "RS256" || meta.typ !== "logout+jwt") throw new Error("Invalid Logout Token header");
  const key = keys.find((jwk) => jwk.kid === meta.kid);
  if (!key) throw new Error("Missing Logout Token signing key");
  const valid = verify(
    "RSA-SHA256",
    Buffer.from(`${header}.${payload}`),
    createPublicKey({ key, format: "jwk" }),
    Buffer.from(signature, "base64url"),
  );
  if (!valid) throw new Error("Invalid Logout Token signature");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  const { iat, exp } = claims;
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || exp <= iat || exp <= nowSeconds) {
    throw new Error("Invalid or expired Logout Token timestamps");
  }
  return claims;
}
