import { expect, mock, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import { createLogoutTransport, LogoutDestinationRejected, validateAddress } from "../internal/ssrf";

const policy = { allowLoopback: false, allowPrivateNetworks: false, requestTimeoutMs: 1000 };
const local = { ...policy, allowLoopback: true };
const privateOnly = { ...policy, allowPrivateNetworks: true };

test.each([
  "0.0.0.0",
  "0.255.1.1",
  "100.64.0.1",
  "100.127.255.255",
  "169.254.169.254",
  "169.254.0.1",
  "192.0.2.2",
  "198.18.1.1",
  "198.19.1.1",
  "198.51.100.1",
  "203.0.113.1",
  "224.0.0.1",
  "239.1.1.1",
  "240.0.0.1",
  "255.255.255.255",
  "::",
  "::2",
  "::127.0.0.1",
  "::ffff:0:169.254.169.254",
  "64:ff9b::169.254.169.254",
  "64:ff9b::127.0.0.1",
  "64:ff9b::10.0.0.1",
  "64:ff9b:1::1",
  "100::1",
  "2001::1",
  "2001:2::1",
  "2002:a9fe:a9fe::",
  "fe80::1",
  "fec0::1",
  "fd00:ec2::254",
  "febf::1",
  "ff02::1",
  "2001:db8::1",
  "::ffff:169.254.169.254",
  "::ffff:a9fe:a9fe",
  "::ffff:0:0",
  "::ffff:ffff:ffff",
])("always blocks %s", (address) => {
  expect(() => validateAddress(address, { ...local, allowPrivateNetworks: true })).toThrow(LogoutDestinationRejected);
});
test.each(["127.0.0.1", "127.255.1.2", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1"])(
  "loopback opt-in for %s",
  (address) => {
    expect(() => validateAddress(address, privateOnly)).toThrow(LogoutDestinationRejected);
    expect(validateAddress(address, local)).toBeDefined();
  },
);
test.each(["10.1.1.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "fc00::1", "fdff::1", "::ffff:c0a8:101"])(
  "private opt-in for %s",
  (address) => {
    expect(() => validateAddress(address, local)).toThrow(LogoutDestinationRejected);
    expect(validateAddress(address, privateOnly)).toBeDefined();
  },
);
test.each(["1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:808:808"])(
  "permits public %s",
  (address) => {
    expect(validateAddress(address, policy)).toBeDefined();
  },
);
test.each([
  "file:///etc/passwd",
  "https:rp.example/logout",
  "not a url",
  "https://a:b@host/",
  "http://host/#",
  "http://host/#f",
  "http://[::ffff:7f00:1]/",
  "http://2130706433/",
])("rejects %s", async (uri) => {
  expect(await captureRejection(createLogoutTransport(policy)(uri, "token"))).toBeInstanceOf(LogoutDestinationRejected);
});
test("checks every address before connecting", async () => {
  const send = createLogoutTransport(local, async () => [{ address: "127.0.0.1" }, { address: "169.254.169.254" }]);
  expect(await captureRejection(send("https://rp.invalid", "token"))).toBeInstanceOf(LogoutDestinationRejected);
});
test("pins DNS and preserves the host without following redirects", async () => {
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      seen.push(req.headers.get("Host") ?? "");
      return new Response(null, { status: 302, headers: { Location: "/private" } });
    },
  });
  const resolve = mock(async () => [{ address: "127.0.0.1" }]);
  try {
    const host = `rp.invalid:${server.port}`;
    expect(await createLogoutTransport(local, resolve)(`http://${host}/logout`, "jwt")).toBe(302);
    expect(seen).toEqual([host]);
    expect(resolve).toHaveBeenCalledTimes(1);
  } finally {
    await server.stop(true);
  }
});
test("times out DNS resolution and unresponsive RPs", async () => {
  const send = createLogoutTransport({ ...local, requestTimeoutMs: 30 }, () => new Promise(() => {}));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      await Bun.sleep(200);
      return new Response(null, { status: 204 });
    },
  });
  try {
    for (const uri of ["http://rp.invalid", server.url.href])
      expect(await captureRejection(send(uri, "jwt"))).toMatchObject({ name: "AbortError" });
  } finally {
    await server.stop(true);
  }
});
