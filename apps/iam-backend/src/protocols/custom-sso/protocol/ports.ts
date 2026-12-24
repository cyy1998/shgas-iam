import type { RefreshTokenFamilyPort } from "@backend/identity/refresh-token-family";
import type { AuthorizationStore } from "../../authentication-continuation";
import type { CustomSsoCodeRecord, CustomSsoContinuation } from "./continuation";

export interface CustomSsoRefreshResult {
  sid: string;
  ttl: number;
  refreshToken: string;
  refreshTtl: number;
}

export interface CustomSsoProtocolStores {
  codes: AuthorizationStore<CustomSsoContinuation, CustomSsoCodeRecord> & {
    consumeTrustedResume(input: {
      handle: string;
      client: string;
      redirectUrl: string;
      state?: string;
    }): Promise<Buffer | null>;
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
