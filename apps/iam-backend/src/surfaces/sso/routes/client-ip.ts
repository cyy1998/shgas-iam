import { getConnInfo } from "@hono/bun";
import { RETRYABLE_SERVICE_UNAVAILABLE } from "@iam/contracts-core";
import type { Context } from "hono";

export class ClientIpUnavailableError extends Error {
  readonly retryability = RETRYABLE_SERVICE_UNAVAILABLE;

  constructor() {
    super("Client address unavailable");
    this.name = "ClientIpUnavailableError";
  }
}

export function requireClientIp(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header("X-Forwarded-For")?.split(",")[0]?.trim();
    if (forwarded) return forwarded;
  }

  let peer: string | undefined;
  try {
    peer = getConnInfo(c).remote.address;
  } catch {
    throw new ClientIpUnavailableError();
  }
  if (!peer) throw new ClientIpUnavailableError();
  return peer;
}
