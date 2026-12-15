import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

interface GraceBinding {
  clientId: string;
  familyId: string;
  oldRefreshToken: string;
  oldDigest: string;
  graceFingerprint: string;
}

function graceCipherParameters(prefix: string, binding: GraceBinding) {
  const { clientId, familyId, oldRefreshToken, oldDigest, graceFingerprint } = binding;
  return {
    key: Buffer.from(hkdfSync("sha256", oldRefreshToken, familyId, "iam:rt:grace:v1", 32)),
    aad: Buffer.from(JSON.stringify([prefix, clientId, familyId, oldDigest, graceFingerprint])),
  };
}

export function sealGrace(prefix: string, binding: GraceBinding, payload: unknown) {
  const { key, aad } = graceCipherParameters(prefix, binding);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function unsealGrace(prefix: string, binding: GraceBinding, sealed: string): unknown {
  const { key, aad } = graceCipherParameters(prefix, binding);
  const envelope = Buffer.from(sealed, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, envelope.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(envelope.subarray(12, 28));
  const clear = Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]);
  return JSON.parse(clear.toString("utf8"));
}
