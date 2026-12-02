import { BlockList, isIP } from "node:net";

export function createRecoverySourceResolver(trustedProxyCidrs: readonly string[]) {
  const trustedProxies = new BlockList();
  for (const cidr of trustedProxyCidrs) {
    const slash = cidr.indexOf("/");
    const address = cidr.slice(0, slash);
    trustedProxies.addSubnet(address, Number(cidr.slice(slash + 1)), isIP(address) === 4 ? "ipv4" : "ipv6");
  }

  return (peerIp?: string, realIp?: string): string | undefined => {
    if (!peerIp) return undefined;
    const peerVersion = isIP(peerIp);
    if (!peerVersion) return undefined;
    const forwarded = realIp?.trim();
    const source =
      forwarded &&
      !forwarded.includes("%") &&
      isIP(forwarded) &&
      trustedProxies.check(peerIp, peerVersion === 4 ? "ipv4" : "ipv6")
        ? forwarded
        : peerIp;
    if (isIP(source) === 4) return source;
    const canonical = new URL(`http://[${source.split("%")[0]}]/`).hostname.slice(1, -1);
    const [, highHex, lowHex] = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/u.exec(canonical) ?? [];
    if (!highHex || !lowHex) return canonical;
    const high = Number.parseInt(highHex, 16);
    const low = Number.parseInt(lowHex, 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  };
}
