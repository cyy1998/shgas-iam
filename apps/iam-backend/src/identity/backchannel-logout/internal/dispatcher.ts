import { randomUUID } from "node:crypto";
import type { Database } from "@backend/platform/db";
import { oidcBackchannelLogoutDeliveries as delivery } from "@backend/platform/db/schema/public";
import type { OidcLogoutTokenSigningPort } from "@backend/platform/runtime/oidc-signing";
import { and, eq, sql } from "drizzle-orm";
import { createLogoutTransport, LogoutDestinationRejected } from "./ssrf";

export interface BackchannelLogoutDispatcherConfig {
  db: Database;
  sql: Pick<Database["$client"], "listen">;
  signer: OidcLogoutTokenSigningPort;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  allowPrivateNetworks?: boolean;
  allowLoopback?: boolean;
  leaseTimeoutMs?: number;
  batchSize?: number;
  transport?: ReturnType<typeof createLogoutTransport>;
  logger?: { warn: (data: object, message: string) => void };
}

const backoffSeconds = [1, 5, 15, 60, 300];

type Attempt = Pick<
  typeof delivery.$inferSelect,
  "issuer" | "clientCode" | "subjectIdentifier" | "sid" | "backchannelLogoutUri" | "attempts" | "maxAttempts"
>;
export async function sendLogout(
  row: Attempt,
  signer: OidcLogoutTokenSigningPort,
  transport: ReturnType<typeof createLogoutTransport>,
) {
  let lastHttpStatus: number | null = null;
  let lastError: string;
  try {
    const token = await signer.signLogoutToken({
      iss: row.issuer,
      aud: row.clientCode,
      sub: row.subjectIdentifier,
      ...(row.sid ? { sid: row.sid } : {}),
      iat: Math.floor(Date.now() / 1000),
      jti: randomUUID(),
    });
    lastHttpStatus = await transport(row.backchannelLogoutUri, token);
    if (lastHttpStatus === 200 || lastHttpStatus === 204) {
      return { status: "delivered", lastHttpStatus, lastError: null } as const;
    }
    lastError = `http_${lastHttpStatus}`;
  } catch (error) {
    if (error instanceof LogoutDestinationRejected) lastError = "destination_rejected";
    else if (error instanceof Error && error.name === "AbortError") lastError = "timeout";
    else lastError = "delivery_error";
  }
  if (lastHttpStatus === 400 || lastError === "destination_rejected" || row.attempts >= row.maxAttempts) {
    return { status: "failed", lastHttpStatus, lastError } as const;
  }
  return {
    status: "pending",
    lastHttpStatus,
    lastError,
    delaySeconds: backoffSeconds[row.attempts - 1] ?? 300,
  } as const;
}

export function createBackchannelLogoutDispatcher(config: BackchannelLogoutDispatcherConfig) {
  const {
    db,
    signer,
    pollIntervalMs = 1000,
    requestTimeoutMs = 5000,
    batchSize = 20,
    leaseTimeoutMs = Math.max(30000, requestTimeoutMs * 2),
  } = config;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError("Invalid logout batch size");
  const transport =
    config.transport ??
    createLogoutTransport({
      requestTimeoutMs,
      allowPrivateNetworks: config.allowPrivateNetworks ?? false,
      allowLoopback: config.allowLoopback ?? false,
    });
  const clearLease = { processingToken: null, processingStartedAt: null };

  async function processBatchOnce() {
    await db
      .update(delivery)
      .set({
        status: sql`CASE WHEN attempts < max_attempts THEN 'pending' ELSE 'failed' END`,
        nextAttemptAt: sql`now()`,
        lastError: "lease_expired",
        ...clearLease,
      })
      .where(
        sql`status = 'processing' AND processing_started_at <= now() - ${leaseTimeoutMs} * interval '1 millisecond'`,
      );

    const processingToken = randomUUID();
    const claimed = await db
      .update(delivery)
      .set({
        status: "processing",
        processingToken,
        processingStartedAt: sql`now()`,
        attempts: sql`attempts + 1`,
      })
      .where(sql`id IN (SELECT id FROM ${delivery} WHERE status='pending' AND next_attempt_at <= now()
      ORDER BY next_attempt_at, id LIMIT ${batchSize} FOR UPDATE SKIP LOCKED)`)
      .returning();

    const results = await Promise.allSettled(
      claimed.map(async (row) => {
        const result = await sendLogout(row, signer, transport);
        await db
          .update(delivery)
          .set({
            ...clearLease,
            status: result.status,
            lastError: result.lastError,
            lastHttpStatus: result.lastHttpStatus,
            deliveredAt: result.status === "delivered" ? sql`now()` : null,
            nextAttemptAt:
              result.status === "pending" ? sql`now() + ${result.delaySeconds} * interval '1 second'` : undefined,
          })
          .where(and(eq(delivery.id, row.id), eq(delivery.processingToken, processingToken)));
      }),
    );
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
    return claimed.length;
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let listener: Promise<{ unlisten(): Promise<void> } | undefined> | undefined;
  let draining: Promise<void> | undefined;
  let requested = false;

  function wake() {
    if (!timer) return;
    requested = true;
    if (draining) return;
    draining = drain();
  }
  async function drain() {
    try {
      while (timer && requested) {
        requested = false;
        if ((await processBatchOnce()) === batchSize) requested = true;
      }
    } catch {
      config.logger?.warn({}, "Back-channel logout batch failed");
    } finally {
      draining = undefined;
    }
  }
  function subscribe() {
    // postgres.js restores an established LISTEN on reconnect. Retry initial connection failures on the next poll.
    listener ??= config.sql.listen("oidc_bcl_wakeup", wake, wake).catch(() => {
      listener = undefined;
      config.logger?.warn({}, "Back-channel logout listener unavailable");
      return undefined;
    });
    return listener;
  }
  async function start() {
    if (timer) return;
    timer = setInterval(() => {
      void subscribe();
      wake();
    }, pollIntervalMs);
    await subscribe();
    wake();
  }
  async function stop() {
    clearInterval(timer);
    timer = undefined;
    const subscription = await listener;
    listener = undefined;
    try {
      await subscription?.unlisten();
    } catch {
      config.logger?.warn({}, "Back-channel logout listener disconnected");
    }
    await draining;
  }
  return { processBatchOnce, start, stop };
}
