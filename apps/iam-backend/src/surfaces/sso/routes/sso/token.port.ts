export interface ClientAuthRateLimiter {
  isBlocked(clientCode: string, ip: string): Promise<{ blocked: false } | { blocked: true; retryAfterSeconds: number }>;
  recordFailure(clientCode: string, ip: string): Promise<void>;
  clear(clientCode: string, ip: string): Promise<void>;
}
