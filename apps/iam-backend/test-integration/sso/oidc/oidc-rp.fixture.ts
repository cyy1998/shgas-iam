import { expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { publishUserDocument } from "@backend/documents/core/testing";
import { createUserSessionAuthenticationAdapter } from "@backend/identity/authentication/login";
import { createClientSnapshotRuntime } from "@backend/identity/client-snapshot";
import { createSubjectAccessSessionStack } from "@backend/identity/subject-access";
import { clients, customAttributeDefinitions } from "@backend/platform/db/schema/public";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient } from "@backend/platform/db/testing/seed";
import { createOidcLoginContinuation } from "@backend/protocols/oidc/auth";
import { verifySignedLogoutToken } from "@backend/protocols/oidc/testing/signing";
import { createSsoApiApp } from "@backend/surfaces/sso/bootstrap";
import { parseSsoApiEnv } from "@backend/surfaces/sso/env";
import {
  type ClientSsoConfig,
  ClientSsoConfigSchema,
  ClientSsoProtocol,
  OidcClientType,
  OidcScope,
} from "@iam/contracts-core";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import { createEntryEnvironment } from "../support/api-env.fixture";
import type { useSsoRedis } from "../support/sso-testkit";

const entries = ["internal", "external"] as const;
type Entry = (typeof entries)[number];
type IdentityOptions = {
  backchannelLogoutUri?: string;
  backchannelLogoutSessionRequired?: boolean;
  publicClientAdmissionFilter?: Record<string, unknown>;
  refreshToken?: ClientSsoConfig["refreshToken"];
  confidentialSettings?: Pick<
    Extract<ClientSsoConfig, { protocol: ClientSsoProtocol.Oidc }>,
    "tokenEndpointAuthMethod" | "pkceRequired"
  >;
};

export async function createOidcRpFixture(
  apiRedis: Omit<ReturnType<ReturnType<typeof useSsoRedis>>, "db">,
  redirectUri: string,
  sessionTtlSeconds = 86_400,
) {
  const redisUrl = apiRedis.url;
  const resources = createTestResourceCleanupStack();
  try {
    const pg = await createDrizzlePostgresTestHarness();
    resources.registerCleanup(pg.close);
    const redisScope = await apiRedis.openScope("oidc-rp", ["session"]);
    resources.registerCleanup(redisScope.close);
    const redis = redisScope.clients.session;
    const namespace = `oidc-rp:${randomUUID()}`;
    const oidcNamespace = `${namespace}:oidc`;
    const secret = "rp-synthetic-secret-for-local-testing";
    const { kernel, checkLogin } = createSubjectAccessSessionStack({
      db: pg.db,
      readSessionTtls: async () => ({
        userSessionTtlSeconds: sessionTtlSeconds,
        clientSessionTtlSeconds: sessionTtlSeconds,
      }),
    });
    const sessions = createUserSessionAuthenticationAdapter(kernel, checkLogin);
    const oidc = createOidcLoginContinuation({
      kernel,
      db: pg.db,
      clients: createClientSnapshotRuntime({ db: pg.db, redis }).client,
    });
    await pg.db.insert(customAttributeDefinitions).values({
      entityType: "user",
      code: "remote",
      displayName: "Remote",
      valueType: "boolean",
    });
    const fixtureIdentities = new Map<string, string>();
    let nextMobileSuffix = 1;
    async function seedIdentity({
      confidentialSettings,
      refreshToken,
      backchannelLogoutUri,
      backchannelLogoutSessionRequired,
    }: IdentityOptions) {
      const subjectIdentifier = randomUUID();
      const username = `oidc-${randomUUID()}`;
      const clientId = `oidc-${randomUUID()}`;
      const publicClientId = `oidc-${randomUUID()}`;
      const mobile = `+86138${String(nextMobileSuffix++).padStart(8, "0")}`;
      const sql = pg.sql;
      const [user] = await sql<
        { id: number }[]
      >`INSERT INTO "user" (subject_identifier, username, name, mobile_phone, custom_attributes) VALUES (${subjectIdentifier}, ${username}, 'Conformance User', ${mobile}, '{"remote":false}'::jsonb) RETURNING id`;
      if (!user) throw new Error("Synthetic user insert did not return an id");
      await publishUserDocument(pg.db, user.id);
      for (const code of [clientId, publicClientId]) {
        const config = {
          protocol: ClientSsoProtocol.Oidc,
          clientType: code === publicClientId ? OidcClientType.Public : OidcClientType.Confidential,
          redirectUris: [redirectUri],
          postLogoutRedirectUris: [redirectUri],
          backchannelLogoutUri,
          backchannelLogoutSessionRequired,
          allowedScopes: [
            OidcScope.OpenId,
            OidcScope.Profile,
            OidcScope.Phone,
            OidcScope.IamCustomAttributes,
            OidcScope.IamEmployments,
          ],
          refreshToken,
          ...(code === publicClientId ? {} : confidentialSettings),
        };
        await seedClient(pg.db, {
          clientCode: code,
          clientName: "Conformance synthetic client",
          clientSecret: `internal-${code}`,
          ssoEnabled: true,
          ssoConfig: ClientSsoConfigSchema.parse(config),
          ssoSecret: code === publicClientId ? undefined : secret,
        });
      }
      const fixtureLoginKey = randomUUID();
      fixtureIdentities.set(fixtureLoginKey, subjectIdentifier);
      return {
        userId: user.id,
        subjectIdentifier,
        username,
        clientId,
        publicClientId,
        secret,
        mobile,
        fixtureLoginKey,
      };
    }

    const runtimes: Partial<Record<Entry, Awaited<ReturnType<typeof createSsoApiApp>>>> = {};
    // Close the listeners before the runtimes, whose startup needs the bound origins.
    for (const entry of entries) resources.registerCleanup(() => runtimes[entry]?.close());
    function listen(entry: Entry) {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request, server) {
          if (new URL(request.url).pathname === "/__fixture/login") {
            const subject = fixtureIdentities.get(request.headers.get("X-Fixture-Login-Key") ?? "");
            if (request.method !== "POST" || !subject) return new Response(null, { status: 404 });
            const cookies = new Bun.CookieMap(request.headers.get("Cookie") ?? "");
            const handle = new URL(request.url).searchParams.get("oidcReturn");
            const bindSession = handle
              ? await oidc
                  .forIssuer(`${origins[entry]}/oidc`)
                  .prepareLogin(handle, cookies.get("oidc_interaction_binding") ?? "")
              : undefined;
            const { token } = await sessions.createPrincipalSession(subject, {
              amr: ["pwd"],
              existingSessionToken: cookies.get("global_session") ?? undefined,
              bindSession,
            });
            return new Response(null, {
              headers: { "Set-Cookie": `global_session=${token}; Path=/; HttpOnly; SameSite=Lax` },
            });
          }
          const forwarded = new Request(request);
          const peer = server.requestIP(request);
          if (peer) forwarded.headers.set("X-Forwarded-For", peer.address);
          return runtimes[entry]?.app.fetch(forwarded) ?? new Response(null, { status: 503 });
        },
      });
      resources.registerCleanup(() => server.stop(true));
      return server;
    }
    const servers = { internal: listen("internal"), external: listen("external") };
    const origins = { internal: servers.internal.url.origin, external: servers.external.url.origin };
    for (const entry of entries) {
      const { port } = servers[entry];
      if (port === undefined) throw new Error("OIDC fixture requires a TCP listener");
      const env = parseSsoApiEnv(
        createEntryEnvironment(
          { hostname: "127.0.0.1", port, temporaryDirectory: "/tmp" },
          {
            IAM_SSO_API_DATABASE_URL: pg.databaseUrl,
            IAM_SSO_API_REDIS_URL: redisUrl,
            IAM_SSO_API_SESSION_KERNEL_NAMESPACE: namespace,
            IAM_SSO_API_OIDC_NAMESPACE: oidcNamespace,
            IAM_SSO_API_LOG_LEVEL: "silent",
            IAM_SSO_API_LOGIN_ENDPOINT: "/login",
          },
        ),
      );
      runtimes[entry] = await createSsoApiApp({ env });
    }
    apiRedis.registerStopExecutor(resources.close);
    return {
      origins,
      db: pg.db,
      databaseUrl: pg.databaseUrl,
      redis,
      oidcNamespace,
      kernel,
      async createIdentity(options: IdentityOptions = {}) {
        const { publicClientAdmissionFilter } = options;
        const identity = await seedIdentity(options);
        if (publicClientAdmissionFilter) {
          await pg.db
            .update(clients)
            .set({ admissionEnabled: true, admissionFilter: publicClientAdmissionFilter })
            .where(eq(clients.clientCode, identity.publicClientId));
        }
        return identity;
      },
    };
  } catch (error) {
    return await resources.cleanupAfterFailure(error);
  }
}

export function createBrowserRequest() {
  const cookies = new Map<string, string>();
  async function request(url: string | URL, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("Cookie", Array.from(cookies, ([name, value]) => `${name}=${value}`).join("; "));
    const response = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";", 1)[0] ?? "";
      const separator = pair.indexOf("=");
      cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
    return response;
  }
  return { cookies, request };
}

export async function verifyLogoutToken(
  token: string,
  expected: { issuer: string; clientId: string; subject: string; sid?: string },
) {
  const jwks = await (await fetch(`${expected.issuer}/jwks`)).json();
  const now = Date.now() / 1000;
  const claims = verifySignedLogoutToken(token, jwks.keys, now);
  expect(claims).toEqual({
    iss: expected.issuer,
    aud: expected.clientId,
    sub: expected.subject,
    ...(expected.sid ? { sid: expected.sid } : {}),
    iat: expect.any(Number),
    exp: claims.iat + 120,
    jti: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    events: { "http://schemas.openid.net/event/backchannel-logout": {} },
  });
  expect(Math.abs(claims.iat - now)).toBeLessThan(30);
  expect(claims).not.toHaveProperty("nonce");
}
