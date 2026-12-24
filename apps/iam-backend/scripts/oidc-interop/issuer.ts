import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { publishUserDocument } from "@backend/documents/core/testing";
import { createUserSessionAuthenticationAdapter } from "@backend/identity/authentication/login";
import {
  type BackchannelLogoutDispatcherConfig,
  createBackchannelLogoutDispatcher,
} from "@backend/identity/backchannel-logout";
import { createClientSnapshotRuntime } from "@backend/identity/client-snapshot";
import type { UserSessionBinding } from "@backend/identity/session-kernel/core";
import { createSubjectAccessSessionStack } from "@backend/identity/subject-access";
import { createDrizzle } from "@backend/platform/db";
import { seedClient, seedUser } from "@backend/platform/db/testing/seed";
import { createOidcSigningKeys } from "@backend/platform/runtime/oidc-signing";
import { createOidcLoginContinuation } from "@backend/protocols/oidc/auth";
import { signingKeys } from "@backend/protocols/oidc/testing/signing";
import { createSsoApiApp } from "@backend/surfaces/sso/bootstrap";
import { parseSsoApiEnv } from "@backend/surfaces/sso/env";
import { ClientSsoProtocol, OidcClientType, OidcScope, OidcTokenEndpointAuthMethod } from "@iam/contracts-core";
import {
  createExclusiveRedisTestHarness,
  type OwnedTestResourceLifecycle,
} from "@iam/test-support/external-test-resources";
import { createEmptyPostgresTestHarness } from "@iam/test-support/postgres-test-harness";
import { migrate } from "drizzle-orm/postgres-js/migrator";

import { formatRedisSlotUrl, integrationRedisSlotLimit } from "../../../../scripts/test-resources/redis-preflight";

export const root = resolve(import.meta.dir, "../../../..");
export const loginPath = "/__conformance/login";

type IssuerOptions = {
  clients: {
    client_id: string;
    client_secret: string;
    backchannel_logout_uri?: string;
    backchannel_logout_session_required?: boolean;
  }[];
  logoutTransport?: BackchannelLogoutDispatcherConfig["transport"];
  redirectUri: string;
  pkceRequired: boolean;
  postLogoutRedirectUri?: string;
  tls?: { cert: Bun.BunFile; key: Bun.BunFile; hostname: string };
  onTokenResponse?: (status: number) => void;
};

export async function startIssuer({ registerCleanup }: OwnedTestResourceLifecycle, options: IssuerOptions) {
  const environment = {
    ...process.env,
    IAM_TEST_POSTGRES_URL:
      process.env.IAM_TEST_POSTGRES_URL ?? "postgresql://iam_test:iam_test@127.0.0.1:55432/iam_test",
    IAM_TEST_REDIS_URL: formatRedisSlotUrl(
      process.env.IAM_TEST_REDIS_URL ?? "redis://127.0.0.1:56379/0",
      integrationRedisSlotLimit,
    ),
  };
  const pg = await createEmptyPostgresTestHarness({ environment, client: { max: 4, onnotice: () => {} } });
  registerCleanup(pg.close);
  const redis = createExclusiveRedisTestHarness({ environment });
  registerCleanup(() => redis.reset());
  const db = createDrizzle(pg.sql);
  await migrate(db, { migrationsFolder: resolve(import.meta.dir, "../../src/platform/db/migrations") });
  const user = await seedUser(db, { username: "interop", name: "Interop User", mobile: "+8613800000000" });
  await publishUserDocument(db, user.id);
  const { kernel, checkLogin } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 3600, clientSessionTtlSeconds: 1800 }),
  });
  const sessions = createUserSessionAuthenticationAdapter(kernel, checkLogin);
  const login = (bindSession?: UserSessionBinding) =>
    sessions.createPrincipalSession(user.subjectIdentifier, { amr: ["pwd"], bindSession });
  const snapshots = await redis.openScope("interop", ["snapshot"]);
  const oidc = createOidcLoginContinuation({
    db,
    kernel,
    clients: createClientSnapshotRuntime({ db, redis: snapshots.clients.snapshot }).client,
  });
  const password = randomUUID();
  async function loginPage(request: Request, url: URL) {
    const oidcReturn = url.searchParams.get("oidcReturn");
    if (!oidcReturn) return new Response(null, { status: 400 });
    if (request.method === "GET")
      return new Response(
        `<!doctype html><html lang="en"><title>IAM test login</title>
        <h1>Sign in</h1>
        <form method="post">
          <input name="username">
          <input name="password" type="password">
          <button id="login" type="submit">Sign in</button>
        </form></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
      );
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const form = await request.formData();
    if (form.get("username") !== user.username || form.get("password") !== password)
      return new Response(null, { status: 403 });
    const cookies = new Bun.CookieMap(request.headers.get("Cookie") ?? "");
    const bindSession = await oidc
      .forIssuer(`${origin}/oidc`)
      .prepareLogin(oidcReturn, cookies.get("oidc_interaction_binding") ?? "");
    const { token } = await login(bindSession);
    return new Response(null, {
      status: 303,
      headers: {
        "Set-Cookie": `global_session=${token}; Path=/; Secure; HttpOnly; SameSite=Lax`,
        Location: `/oidc/resume?${new URLSearchParams({ oidcReturn })}`,
      },
    });
  }

  const tls = options.tls;
  let runtime: Awaited<ReturnType<typeof createSsoApiApp>> | undefined;
  redis.registerStopExecutor(() => runtime?.close());
  const server = Bun.serve({
    hostname: tls ? "0.0.0.0" : "127.0.0.1",
    port: 0,
    tls: tls && { key: tls.key, cert: tls.cert },
    async fetch(request, server) {
      const url = new URL(request.url);
      if (!runtime) return new Response(null, { status: 503 });
      if (tls && url.pathname === loginPath) return loginPage(request, url);
      const response = await runtime.app.fetch(request, server);
      if (url.pathname === "/oidc/token") options.onTokenResponse?.(response.status);
      return response;
    },
  });
  registerCleanup(() => server.stop(true));
  const origin = tls ? `https://${tls.hostname}:${server.port}` : server.url.origin;
  const namespace = `interop:${randomUUID()}`;
  const env = parseSsoApiEnv({
    NODE_ENV: "production",
    IAM_SSO_API_SSO_ORIGIN: origin,
    IAM_SSO_API_CLIENT_SSO_SECRET_PEPPERS_JSON: JSON.stringify({ v1: "ab".repeat(32) }),
    IAM_SSO_API_DATABASE_URL: pg.databaseUrl,
    IAM_SSO_API_REDIS_URL: redis.url,
    IAM_SSO_API_SESSION_KERNEL_NAMESPACE: namespace,
    IAM_SSO_API_OIDC_NAMESPACE: `${namespace}:oidc`,
    IAM_SSO_API_LOG_LEVEL: "silent",
    IAM_SSO_API_LOGIN_ENDPOINT: loginPath,
    IAM_SSO_API_OIDC_COOKIE_SECURE: String(Boolean(tls)),
    IAM_SSO_API_OIDC_TRUST_PROXY: "false",
    IAM_SSO_API_OIDC_CURRENT_JWK_JSON: signingKeys(),
  });
  for (const client of options.clients) {
    await seedClient(db, {
      clientCode: client.client_id,
      ssoEnabled: true,
      ssoSecret: client.client_secret,
      ssoSecretPeppers: env.clientSsoSecretPeppers,
      ssoConfig: {
        protocol: ClientSsoProtocol.Oidc,
        clientType: OidcClientType.Confidential,
        pkceRequired: options.pkceRequired,
        tokenEndpointAuthMethods: [
          OidcTokenEndpointAuthMethod.ClientSecretBasic,
          OidcTokenEndpointAuthMethod.ClientSecretPost,
        ],
        allowedScopes: [OidcScope.OpenId, OidcScope.Profile, OidcScope.Phone],
        refreshToken: { enabled: true },
        backchannelLogoutUri: client.backchannel_logout_uri,
        backchannelLogoutSessionRequired: client.backchannel_logout_session_required,
        redirectUris: [options.redirectUri],
        postLogoutRedirectUris: options.postLogoutRedirectUri ? [options.postLogoutRedirectUri] : [],
      },
    });
  }

  runtime = await createSsoApiApp({ env });
  if (options.logoutTransport) {
    const dispatcher = createBackchannelLogoutDispatcher({
      db,
      sql: pg.sql,
      signer: createOidcSigningKeys(env.oidc),
      pollIntervalMs: 200,
      transport: options.logoutTransport,
    });
    registerCleanup(dispatcher.stop);
    await dispatcher.start();
  }
  return {
    db,
    clientSsoSecretPeppers: env.clientSsoSecretPeppers,
    issuer: `${origin}/oidc`,
    login,
    username: user.username,
    password,
    redis,
    namespace: env.oidc.namespace,
  };
}
