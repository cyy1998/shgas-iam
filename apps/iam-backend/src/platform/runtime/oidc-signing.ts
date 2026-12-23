import { Buffer } from "node:buffer";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { z } from "zod";

const rsaPrivateJwk = z.object({
  kty: z.literal("RSA"),
  kid: z.string().min(1),
  alg: z.literal("RS256"),
  use: z.literal("sig").optional(),
  n: z.string().min(1),
  e: z.string().min(1),
  d: z.string().min(1),
  p: z.string().min(1),
  q: z.string().min(1),
  dp: z.string().min(1),
  dq: z.string().min(1),
  qi: z.string().min(1),
});

export const OIDC_BACKCHANNEL_LOGOUT_EVENT = "http://schemas.openid.net/event/backchannel-logout";
const LOGOUT_TOKEN_TTL_SECONDS = 120;

const logoutTokenClaims = z
  .strictObject({
    iss: z.string().min(1),
    aud: z.string().min(1),
    iat: z.int(),
    jti: z.string().min(1),
    sub: z.string().min(1).optional(),
    sid: z.string().min(1).optional(),
  })
  .refine(({ sub, sid }) => sub !== undefined || sid !== undefined, "Logout Token requires sub or sid");

export type OidcLogoutTokenClaims = z.infer<typeof logoutTokenClaims>;

export interface OidcLogoutTokenSigningPort {
  signLogoutToken: (claims: OidcLogoutTokenClaims) => Promise<string>;
}

export interface OidcSigningPort {
  sign: (claims: Record<string, unknown>, options?: { typ?: "JWT" | "logout+jwt" }) => Promise<string>;
  jwks: () => { keys: Array<{ kty: "RSA"; kid: string; alg: "RS256"; use: "sig"; n: string; e: string }> };
}
export interface OidcHintVerificationPort {
  verifyLogoutHint: (
    token: string,
    issuer: string,
  ) => Promise<{ clientId: string; subjectIdentifier: string; sid?: string }>;
}

export class OidcSigningKeyConfigurationError extends Error {
  constructor(
    readonly slot: "current" | "previous",
    message: string,
  ) {
    super(message);
  }
}

/** Only the current key signs. Both keys can verify ID Token hints. */
export function createOidcSigningKeys(options: {
  currentJwkJson: string;
  previousJwkJson?: string;
}): OidcSigningPort & OidcHintVerificationPort & OidcLogoutTokenSigningPort {
  function load(slot: "current" | "previous", json: string) {
    try {
      const jwk = rsaPrivateJwk.parse(JSON.parse(json));
      const key = createPrivateKey({ key: jwk, format: "jwk" });
      const { n, e } = createPublicKey(key).export({ format: "jwk" });
      if (!n || !e) throw new Error("Missing RSA public parameters");
      return {
        key,
        public: {
          kty: "RSA" as const,
          kid: jwk.kid,
          alg: "RS256" as const,
          use: "sig" as const,
          n,
          e,
        },
      };
    } catch {
      throw new OidcSigningKeyConfigurationError(slot, "must be a valid RSA private signing JWK");
    }
  }
  const current = load("current", options.currentJwkJson);
  const previous = options.previousJwkJson ? load("previous", options.previousJwkJson) : undefined;
  if (previous?.public.kid === current.public.kid) {
    throw new OidcSigningKeyConfigurationError("previous", "must have a different kid from the current signing key");
  }
  const signToken: OidcSigningPort["sign"] = async (claims, { typ = "JWT" } = {}) => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = `${encode({ alg: "RS256", kid: current.public.kid, typ })}.${encode(claims)}`;
    return `${input}.${sign("RSA-SHA256", Buffer.from(input), current.key).toString("base64url")}`;
  };

  return {
    sign: signToken,
    async signLogoutToken(claims) {
      const payload = logoutTokenClaims.parse(claims);
      return signToken(
        { ...payload, exp: payload.iat + LOGOUT_TOKEN_TTL_SECONDS, events: { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: {} } },
        { typ: "logout+jwt" },
      );
    },
    async verifyLogoutHint(token, issuer) {
      if (token.length > 32768 || !/^[\w-]+\.[\w-]+\.[\w-]+$/u.test(token)) throw new Error("Invalid ID Token hint");
      const [header = "", payload = "", signature = ""] = token.split(".");
      const parsedHeader = z
        .object({
          alg: z.literal("RS256"),
          kid: z.string().min(1),
          typ: z.literal("JWT").optional(),
          crit: z.never().optional(),
          b64: z.literal(true).optional(),
        })
        .parse(JSON.parse(Buffer.from(header, "base64url").toString("utf8")));
      const key = [current, previous].find((value) => value?.public.kid === parsedHeader.kid);
      if (
        !key ||
        !verify(
          "RSA-SHA256",
          Buffer.from(`${header}.${payload}`),
          createPublicKey(key.key),
          Buffer.from(signature, "base64url"),
        )
      ) {
        throw new Error("Invalid ID Token hint signature");
      }
      // Logout deliberately accepts expired ID Tokens, as the previous Provider did.
      const claims = z
        .object({
          events: z.never().optional(),
          iss: z.literal(issuer),
          aud: z.string().min(1),
          sub: z.string().min(1),
          sid: z.string().min(1).optional(),
          exp: z.number().int(),
          iat: z.number().int(),
          nbf: z.number().optional(),
          azp: z.string().optional(),
        })
        .parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
      if (
        (claims.nbf !== undefined && claims.nbf > Date.now() / 1000 + 15) ||
        (claims.azp !== undefined && claims.azp !== claims.aud)
      ) {
        throw new Error("Invalid ID Token hint claims");
      }
      return {
        clientId: claims.aud,
        subjectIdentifier: claims.sub,
        ...(claims.sid === undefined ? {} : { sid: claims.sid }),
      };
    },
    jwks: () => ({ keys: [current, ...(previous ? [previous] : [])].map((value) => ({ ...value.public })) }),
  };
}
