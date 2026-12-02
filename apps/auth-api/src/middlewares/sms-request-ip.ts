import { type BlockList, isIP, SocketAddress } from "node:net";
import type { Context } from "hono";
import { getBunServer } from "hono/bun";

function parseIp(address: string | undefined) {
  if (!address) return undefined;
  const version = isIP(address);
  if (version === 4) return SocketAddress.parse(`${address}:0`);
  if (version === 6) return SocketAddress.parse(`[${address}]:0`);
  return undefined;
}

export function getSmsRequestIp(c: Context, trustedProxies: BlockList): string | undefined {
  const server = c.env ? getBunServer<Bun.Server<unknown>>(c) : undefined;
  const peer = parseIp(server?.requestIP?.(c.req.raw)?.address);
  if (!peer) return undefined;
  if (!trustedProxies.check(peer.address, peer.family)) return peer.address;

  // APISIX overwrites X-Real-IP with its resolved client address.
  return parseIp(c.req.header("X-Real-IP"))?.address ?? peer.address;
}
