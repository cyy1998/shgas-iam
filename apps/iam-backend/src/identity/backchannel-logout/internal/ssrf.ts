import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

export class LogoutDestinationRejected extends Error {
  constructor() {
    super("Logout destination rejected");
  }
}

interface NetworkPolicy {
  allowLoopback: boolean;
  allowPrivateNetworks: boolean;
}

function ranges(...cidrs: string[]) {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const slash = cidr.indexOf("/");
    const address = cidr.slice(0, slash);
    list.addSubnet(address, Number(cidr.slice(slash + 1)), isIP(address) === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

const forbidden = ranges(
  "0.0.0.0/8",
  "100.64.0.0/10",
  "169.254.0.0/16",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "::/128",
  "::ffff:0:0:0/96",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "2001::/32",
  "2001:2::/48",
  "2001:db8::/32",
  "2002::/16",
  "fe80::/10",
  "fec0::/10",
  "fd00:ec2::254/128",
  "ff00::/8",
);
forbidden.addRange("::2", "::ffff:ffff", "ipv6");
const loopback = ranges("127.0.0.0/8", "::1/128");
const privateNetworks = ranges("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7");

export function validateAddress(input: string, policy: NetworkPolicy) {
  let address = input;
  if (isIP(input) === 6 && !input.includes("%")) {
    const canonical = new URL(`http://[${input}]/`).hostname.slice(1, -1);
    const [, high, low] = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/u.exec(canonical) ?? [];
    if (high && low) {
      const a = Number.parseInt(high, 16);
      const b = Number.parseInt(low, 16);
      address = [a >> 8, a & 255, b >> 8, b & 255].join(".");
    }
  }
  const family = isIP(address);
  const type = family === 4 ? "ipv4" : "ipv6";
  if (
    !family ||
    address.includes("%") ||
    forbidden.check(address, type) ||
    (!policy.allowLoopback && loopback.check(address, type)) ||
    (!policy.allowPrivateNetworks && privateNetworks.check(address, type))
  ) {
    throw new LogoutDestinationRejected();
  }
  return { address, family };
}

type Resolve = (hostname: string, options: { all: true; verbatim: true }) => Promise<{ address: string }[]>;

export function createLogoutTransport(policy: NetworkPolicy & { requestTimeoutMs: number }, resolve: Resolve = lookup) {
  return async (uri: string, jwt: string) => {
    const url = URL.parse(uri);
    if (!url || !/^https?:\/\/[^/?#]/iu.test(uri) || url.username || url.password || url.href.includes("#")) {
      throw new LogoutDestinationRejected();
    }
    const hostname = url.hostname.replace(/^\[|\]$/gu, "");
    const literal = isIP(hostname);
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), policy.requestTimeoutMs);
    try {
      const answers = literal
        ? [{ address: hostname }]
        : await Promise.race([
            resolve(hostname, { all: true, verbatim: true }),
            new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
            ),
          ]);
      const [pin] = answers.map(({ address }) => validateAddress(address, policy));
      if (!pin) throw new Error("Empty DNS answer");
      const request = url.protocol === "https:" ? httpsRequest : httpRequest;
      const body = `logout_token=${encodeURIComponent(jwt)}`;
      return await new Promise<number>((accept, reject) => {
        const req = request(
          url,
          {
            method: "POST",
            agent: false,
            signal,
            ...(url.protocol === "https:" && !literal ? { servername: hostname } : {}),
            lookup: (_host, options, callback) => {
              if (options.all) callback(null, [pin]);
              else callback(null, pin.address, pin.family);
            },
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              "Cache-Control": "no-store",
              "Content-Length": Buffer.byteLength(body),
            },
          },
          (response) => {
            // Only the status matters. Never buffer an RP body or follow Location.
            response.destroy();
            accept(response.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(body);
      });
    } finally {
      clearTimeout(timer);
    }
  };
}
