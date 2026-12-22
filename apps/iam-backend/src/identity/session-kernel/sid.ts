import { createHmac } from "node:crypto";

export function deriveOidcExternalSid(sidSeed: Buffer, issuer: string, clientId: string): string {
  return `sid_${createHmac("sha256", sidSeed).update(`${issuer}\0${clientId}`).digest("base64url")}`;
}
