import { expect } from "bun:test";
import { createPublicKey, randomUUID, verify } from "node:crypto";
import { publishUserDocument } from "@backend/documents/core/testing";
import { createUserSessionAuthenticationAdapter } from "@backend/identity/authentication/login";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessOperations,
  createSubjectAccessReader,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { clients, customAttributeDefinitions } from "@backend/platform/db/schema/public";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient } from "@backend/platform/db/testing/seed";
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
    const kernel = createSessionKernel<SubjectAccessOperation>({
      db: pg.db,
      readSessionTtls: async () => ({
        userSessionTtlSeconds: sessionTtlSeconds,
        clientSessionTtlSeconds: sessionTtlSeconds,
      }),
      assertOperationActive: requireSubjectAccessOperation,
    });
    const operations = createSubjectAccessOperations({ store: createSubjectAccessReader(pg.db) });
    const sessions = createUserSessionAuthenticationAdapter(kernel, operations);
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
      await sql`INSERT INTO user_document_rebuild_state (user_id, version, status, reason_codes, dirty_at, processed_at) VALUES (${user.id}, 1, 'processed', '["user-updated"]'::jsonb, NOW(), NOW())`;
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
            const existingSessionToken = /(?:^|;\s*)global_session=([^;]+)/u.exec(
              request.headers.get("Cookie") ?? "",
            )?.[1];
            const { token } = await sessions.createPrincipalSession(subject, { amr: ["pwd"], existingSessionToken });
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
      operations,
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
  const parts = token.split(".");
  expect(parts).toHaveLength(3);
  const [header = "", payload = "", signature = ""] = parts;
  const meta = JSON.parse(Buffer.from(header, "base64url").toString());
  expect(meta).toMatchObject({ typ: "logout+jwt", alg: "RS256" });
  const jwks = await (await fetch(`${expected.issuer}/jwks`)).json();
  const key = jwks.keys.find((jwk: { kid: string }) => jwk.kid === meta.kid);
  expect(
    verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`),
      createPublicKey({ key, format: "jwk" }),
      Buffer.from(signature, "base64url"),
    ),
  ).toBe(true);
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  expect(claims).toEqual({
    iss: expected.issuer,
    aud: expected.clientId,
    sub: expected.subject,
    ...(expected.sid ? { sid: expected.sid } : {}),
    iat: expect.any(Number),
    jti: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    events: { "http://schemas.openid.net/event/backchannel-logout": {} },
  });
  expect(Math.abs(claims.iat - Date.now() / 1000)).toBeLessThan(30);
  expect(claims).not.toHaveProperty("nonce");
}
