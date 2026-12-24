import type { RefreshTokenFamilyPort } from "@backend/identity/refresh-token-family";
import type { CodeIssueResult, LoginResume } from "../../authentication-continuation";
import type { CustomSsoCodeRecord, CustomSsoContinuation, CustomSsoContinuationReader } from "./continuation";

export interface CustomSsoRefreshResult {
  sid: string;
  ttl: number;
  refreshToken: string;
  refreshTtl: number;
}

export interface CustomSsoProtocolStores {
  codes: CustomSsoContinuationReader & {
    consumeTrustedResume(input: {
      handle: string;
      client: string;
      redirectUrl: string;
      state?: string;
    }): Promise<Buffer | null>;
    saveCode(record: CustomSsoCodeRecord, resume?: LoginResume<CustomSsoContinuation>): Promise<CodeIssueResult>;
    saveContinuation(
      pending: Omit<CustomSsoContinuation, "version">,
      binding: string,
      ttlSeconds: number,
    ): Promise<string>;
    consumeContinuation(handle: string, binding: string, saved: CustomSsoContinuation): Promise<boolean>;
  };
  exchange: import("@backend/identity/refresh-token-family").CodeExchange;
  refreshTokens: RefreshTokenFamilyPort<CustomSsoRefreshResult>;
  clientAuthRateLimiter: {
    checkBlocked(
      clientId: string,
      ip: string,
    ): Promise<{ blocked: false } | { blocked: true; retryAfterSeconds: number }>;
    recordFailure(clientId: string, ip: string): Promise<void>;
    clear(clientId: string, ip: string): Promise<void>;
  };
}
