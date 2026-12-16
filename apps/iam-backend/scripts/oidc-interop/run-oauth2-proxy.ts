import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { createClientAdmin, createClientRepository } from "@backend/directory/client/admin";
import { createClientCacheInvalidationRuntime } from "@backend/identity/client-snapshot";
import { createSourceUnitOfWork } from "@backend/platform/db";
import { generateClientSsoSecret } from "@backend/platform/runtime/client-sso-secret";
import { createOidcClientAuthRateLimiter } from "@backend/protocols/oidc/client-auth-rate-limit";
import { runWithOwnedTestResources, waitForCondition } from "@iam/test-support/external-test-resources";
import { root, startIssuer } from "./issuer";

type Oauth2ProxyBinarySpec = { version: string; url: string; tarballSha256: string };
const binary: Oauth2ProxyBinarySpec = {
  version: "v7.15.6",
  url: "https://github.com/oauth2-proxy/oauth2-proxy/releases/download/v7.15.6/oauth2-proxy-v7.15.6.linux-amd64.tar.gz",
  tarballSha256: "91b3e86d9c2de679a516e6696704e3fd1acf67e8b8f7be77b618f086f72fb1f0",
};
type Oauth2ProxyVerificationReport = {
  version: string;
  codeChallengeMethod: string;
  rotation: { auth: number; refresh: number[]; previousLastUsedAt: string; revoked: number; error: string };
  auth: { initial: number; limited: number; recovered: number };
  refresh: { limited: number[]; error: string; recovered: number[] };
};

async function resolveBinary() {
  if (process.env.OAUTH2_PROXY_BIN) return process.env.OAUTH2_PROXY_BIN;
  const cache = join(root, ".cache/oidc-interop");
  const path = join(cache, `oauth2-proxy-${binary.version}`);
  if (await Bun.file(path).exists()) return path;
  if (!process.argv.includes("--download") && process.env.OIDC_INTEROP_AUTO_DOWNLOAD !== "1")
    throw new Error(
      `Set OAUTH2_PROXY_BIN to oauth2-proxy ${binary.version} or run pnpm test:oidc:oauth2-proxy --download`,
    );
  if (process.platform !== "linux" || process.arch !== "x64")
    throw new Error("Automatic download requires linux/amd64. Set OAUTH2_PROXY_BIN instead.");
  await mkdir(cache, { recursive: true });
  const temp = await mkdtemp(join(cache, "download-"));
  try {
    const response = await fetch(binary.url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`Download failed with HTTP ${response.status}`);
    const bytes = await response.bytes();
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      binary.tarballSha256,
      "oauth2-proxy SHA-256 mismatch",
    );
    const tar = join(temp, "proxy.tar.gz");
    await Bun.write(tar, bytes);
    const member = `oauth2-proxy-${binary.version}.linux-amd64/oauth2-proxy`;
    await Bun.$`tar -xzf ${tar} -C ${temp} ${member}`;
    await rename(join(temp, member), path);
    return path;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function redirect(response: Response, status: number) {
  assert.equal(response.status, status);
  const location = response.headers.get("Location");
  assert(location, "Missing redirect");
  return new URL(location);
}

const path = await resolveBinary();
const version = (await Bun.$`${path} --version`.text()).trim().split(/\s+/u)[1];
assert.equal(version, binary.version);
const report = await runWithOwnedTestResources<Oauth2ProxyVerificationReport>(async (life) => {
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 503 }) });
  const proxy = socket.url;
  life.registerCleanup(() => socket.stop(true));
  const redirectUri = `${proxy.origin}/oauth2/callback`;
  const client = { client_id: "proxy", client_secret: generateClientSsoSecret() };
  const statuses: number[] = [];
  const { db, clientSsoSecretPeppers, issuer, login, redis, namespace } = await startIssuer(life, {
    clients: [client],
    pkceRequired: true,
    redirectUri,
    onTokenResponse: (status) => statuses.push(status),
  });
  await socket.stop(true);
  const child = Bun.spawn(
    [
      path,
      "--provider=oidc",
      `--oidc-issuer-url=${issuer}`,
      `--client-id=${client.client_id}`,
      `--client-secret=${client.client_secret}`,
      `--cookie-secret=${randomBytes(16).toString("hex")}`,
      "--cookie-secure=false",
      "--email-domain=*",
      `--http-address=${proxy.host}`,
      "--upstream=static://200",
      `--redirect-url=${redirectUri}`,
      "--cookie-refresh=1s",
      "--code-challenge-method=S256",
      "--oidc-email-claim=sub",
      "--request-logging=false",
    ],
    { env: { NO_PROXY: "127.0.0.1,localhost" }, stdout: "ignore", stderr: "inherit" },
  );
  life.registerCleanup(async () => {
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      await child.exited;
    } finally {
      clearTimeout(timer);
    }
  });
  await waitForCondition(
    async () => {
      if (child.exitCode !== null) throw new Error(`oauth2-proxy exited with ${child.exitCode}`);
      return fetch(new URL("/ping", proxy)).then(
        (res) => res.ok,
        () => false,
      );
    },
    { timeoutMs: 10000, intervalMs: 50, description: "oauth2-proxy /ping" },
  );

  const cookies = new Map<string, string>();
  async function get(target: string | URL) {
    const url = new URL(target, proxy);
    assert.equal(url.origin, proxy.origin);
    const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await fetch(url, { headers: { cookie }, redirect: "manual" });
    for (const line of response.headers.getSetCookie()) {
      const pair = /^([^=]+)=([^;]*)/u.exec(line);
      if (!pair?.[1]) throw new Error("Malformed proxy cookie");
      if (!pair[2] || line.includes("Max-Age=0")) cookies.delete(pair[1]);
      else cookies.set(pair[1], pair[2]);
    }
    return response;
  }
  const authUrl = redirect(await get("/oauth2/start?rd=/"), 302);
  assert.equal(authUrl.origin, new URL(issuer).origin);
  const codeChallengeMethod = authUrl.searchParams.get("code_challenge_method");
  assert.equal(codeChallengeMethod, "S256");
  assert.match(authUrl.searchParams.get("code_challenge") ?? "", /^[\w-]{43}$/u);
  const { token } = await login();
  const callback = redirect(
    await fetch(authUrl, { headers: { Cookie: `global_session=${token}` }, redirect: "manual" }),
    303,
  );
  assert.equal((await get(callback)).status, 302);
  assert(cookies.has("_oauth2_proxy"));
  assert.deepEqual(statuses, [200]);
  const initial = (await get("/oauth2/auth")).status;
  assert.equal(initial, 202);

  const probe = (secret: string) =>
    fetch(`${issuer}/token`, {
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from(`${client.client_id}:${secret}`).toString("base64")}` },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "unused" }),
    });
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await probe("wrong")).status, 401);
  const blocked = await probe("wrong");
  assert.equal(blocked.status, 429);
  const { error } = await blocked.json();
  assert.equal(error, "temporarily_unavailable");
  statuses.length = 0;
  async function verifyRefresh(expected: number) {
    // Allow two whole seconds for the proxy’s 1s cookie refresh threshold.
    await Bun.sleep(2100);
    const response = await get("/oauth2/auth");
    assert.equal(response.status, 202);
    assert(cookies.has("_oauth2_proxy"));
    assert(statuses.length > 0, "Expected an automatic refresh request");
    for (const status of statuses) assert.equal(status, expected);
    return { auth: response.status, refresh: statuses.splice(0) };
  }

  const limited = await verifyRefresh(429);
  const before = cookies.get("_oauth2_proxy");
  const scope = await redis.openScope("proxy", ["control"]);
  const limiter = createOidcClientAuthRateLimiter({ redis: scope.clients.control, namespace });
  await limiter.clear(client.client_id, "127.0.0.1");
  const recovered = await verifyRefresh(200);
  assert.notEqual(cookies.get("_oauth2_proxy"), before);
  const { sso } = createClientAdmin({
    clientRepository: createClientRepository(db),
    clientSsoSecretPeppers,
    uow: createSourceUnitOfWork(db, console),
    clientCache: createClientCacheInvalidationRuntime({ redis: scope.clients.control }),
  });
  const target = { clientCode: client.client_id };
  const issued = await sso.rotateSecret({ ...target, overlapHours: 24 });
  assert(issued.previousCredential);
  assert.equal(Date.parse(issued.previousCredential.expiresAt) - Date.parse(issued.createdAt), 24 * 3600_000);
  const previous = async () => (await sso.detail(client.client_id)).ssoSecretState.previous;
  assert.equal((await previous())?.lastUsedAt, null);
  const overlap = await verifyRefresh(200);
  await waitForCondition(async () => !!(await previous())?.lastUsedAt, {
    timeoutMs: 2000,
    description: "previous secret used by oauth2-proxy",
  });
  const previousLastUsedAt = (await previous())?.lastUsedAt;
  assert(previousLastUsedAt);
  assert.equal((await sso.revokePreviousSecret(target)).credentialId, issued.previousCredential.credentialId);
  const revoked = await probe(client.client_secret);
  assert.equal(revoked.status, 401);
  const rejection = await revoked.json();
  assert.equal(rejection.error, "invalid_client");
  return {
    rotation: { ...overlap, previousLastUsedAt, revoked: revoked.status, error: rejection.error },
    version,
    codeChallengeMethod,
    auth: { initial, limited: limited.auth, recovered: recovered.auth },
    refresh: { limited: limited.refresh, error, recovered: recovered.refresh },
  };
});
console.log(JSON.stringify(report, null, 2));
