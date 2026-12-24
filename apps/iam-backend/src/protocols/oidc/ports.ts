import type { RefreshTokenFamilyPort } from "@backend/identity/refresh-token-family";
import type { CodeIssueResult, LoginResume } from "../authentication-continuation";
import type { OidcContinuationStore } from "./continuation";
import type { OidcRefreshMetadata } from "./token-record";
import type { OidcCodeRecord, OidcContinuation, OidcLogoutRecord, OidcTokenResponse } from "./wire";

export interface OidcProtocolStores {
  codes: OidcContinuationStore & {
    saveCode(record: OidcCodeRecord, resume?: LoginResume<OidcContinuation>): Promise<CodeIssueResult>;
    saveContinuation(pending: Omit<OidcContinuation, "version">, binding: string, ttl: number): Promise<string>;
    consumeContinuation(handle: string, binding: string, saved: OidcContinuation): Promise<boolean>;
  };
  exchange: import("@backend/identity/refresh-token-family").CodeExchange;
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
    read(handle: string, binding: string, xsrf: string): Promise<{ value: OidcLogoutRecord } | null>;
    consume(handle: string, binding: string, xsrf: string): Promise<boolean>;
  };
}
