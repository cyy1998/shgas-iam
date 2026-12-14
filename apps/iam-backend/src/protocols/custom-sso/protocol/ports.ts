import type { RefreshTokenFamilyPort } from "@backend/identity/refresh-token-family";
import type {
  CodeLocator,
  CustomSsoCodeRecord,
  CustomSsoContinuationReader,
  PendingAuthorization,
} from "./continuation";
import type { CustomSsoTokenReader, CustomSsoTokenRecord } from "./token-authentication";

export interface CustomSsoRefreshResult {
  sid: string;
  ttl: number;
  refreshToken: string;
  refreshTtl: number;
}

export interface CustomSsoProtocolStores {
  codes: CustomSsoContinuationReader & {
    saveCode(record: CustomSsoCodeRecord): Promise<void>;
    takeCode(
      clientCode: string,
      locator: CodeLocator,
    ): Promise<
      | { kind: "code"; raw: string; now: number }
      | { kind: "replayed"; tokenDigest: string; refreshFamilyId?: string }
      | { kind: "missing" }
    >;
    saveCodeTombstone(record: CustomSsoCodeRecord, tokenDigest: string, refreshFamilyId?: string): Promise<void>;
    saveContinuation(pending: PendingAuthorization, binding: string, ttlSeconds: number): Promise<string>;
    consumeContinuation(handle: string, binding: string): Promise<boolean>;
  };
  tokens: CustomSsoTokenReader & {
    save(bearer: string, record: CustomSsoTokenRecord): Promise<void>;
    remove(bearer: string, record: CustomSsoTokenRecord): Promise<"removed" | "missing" | "replaced">;
    revokeByDigest(digest: string): Promise<"removed" | "missing">;
  };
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
