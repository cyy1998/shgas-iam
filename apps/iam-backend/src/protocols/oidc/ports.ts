import type { RefreshTokenFamilyPort } from "@backend/identity/refresh-token-family";
import type { OidcContinuationStore } from "./continuation";
import type { OidcRefreshMetadata, OidcTokenRecord } from "./token-record";
import type { OidcCodeRecord, OidcContinuation, OidcLogoutRecord, OidcTokenResponse, parseOidcCode } from "./wire";

export interface OidcProtocolStores {
  codes: OidcContinuationStore & {
    saveCode(record: OidcCodeRecord): Promise<void>;
    takeCode(
      clientId: string,
      locator: NonNullable<ReturnType<typeof parseOidcCode>>,
    ): Promise<
      | { kind: "code"; raw: string; now: number }
      | { kind: "replayed"; tokenDigest: string; refreshFamilyId?: string; issuer?: string }
      | { kind: "missing" }
    >;
    saveCodeTombstone(record: OidcCodeRecord, tokenDigest: string, refreshFamilyId?: string): Promise<void>;
    saveContinuation(
      pending: Omit<OidcContinuation, "version" | "expiresAt" | "browserDigest">,
      binding: string,
      ttl: number,
    ): Promise<string>;
    consumeContinuation(handle: string, binding: string): Promise<boolean>;
  };
  tokens: {
    save(bearer: string, record: OidcTokenRecord): Promise<void>;
    read(bearer: string): Promise<OidcTokenRecord | null>;
    remove(bearer: string, record: OidcTokenRecord): Promise<"removed" | "missing" | "replaced">;
    revokeByDigest(digest: string, issuer: string): Promise<"removed" | "missing" | "mismatch">;
  };
  refreshTokens: RefreshTokenFamilyPort<OidcTokenResponse & { refresh_token: string }, OidcRefreshMetadata>;
  clientAuthRateLimiter: {
    checkBlocked(
      clientId: string,
      ip: string,
    ): Promise<{ blocked: false } | { blocked: true; retryAfterSeconds: number }>;
    recordFailure(clientId: string, ip: string): Promise<void>;
    clear(clientId: string, ip: string): Promise<void>;
  };
  logout: {
    save(
      input: Omit<OidcLogoutRecord, "version" | "expiresAt" | "browserDigest" | "csrfDigest">,
      binding: string,
      ttl: number,
    ): Promise<{ handle: string; xsrf: string }>;
    read(handle: string, binding: string, xsrf: string): Promise<{ raw: string; value: OidcLogoutRecord } | null>;
    consume(handle: string, raw: string): Promise<boolean>;
  };
}
