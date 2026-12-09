import { randomUUID } from "node:crypto";
import { publishUserDocument } from "@backend/documents/core/testing";
import { createUserSessionAuthenticationAdapter } from "@backend/identity/authentication/login";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessRuntime,
  createSubjectAccessStore,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { clients } from "@backend/platform/db/schema/public";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createSsoApiApp } from "@backend/surfaces/sso/bootstrap";
import { parseSsoApiEnv } from "@backend/surfaces/sso/env";
import { type ClientSsoConfig, ClientSsoProtocol, OidcClientType, OidcScope } from "@iam/contracts-core";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import { createEntryEnvironment } from "../support/api-env.fixture";
import type { useSsoRedis } from "../support/sso-testkit";

const entries = ["internal", "external"] as const;
type Entry = (typeof entries)[number];
type IdentityOptions = {
  publicClientAdmissionFilter?: Record<string, unknown>;
  confidentialSettings?: Pick<
    Extract<ClientSsoConfig, { protocol: ClientSsoProtocol.Oidc }>,
    "tokenEndpointAuthMethod" | "pkceRequired"
  >;
};

export async function createOidcRpFixture(apiRedis: ReturnType<ReturnType<typeof useSsoRedis>>, redirectUri: string) {
  const redisUrl = apiRedis.url;
  const resources = createTestResourceCleanupStack();
  try {
    const pg = await createDrizzlePostgresTestHarness();
    resources.registerCleanup(pg.close);
    const redisScope = await apiRedis.openScope("oidc-rp", ["session"]);
    resources.registerCleanup(redisScope.close);
    const redis = redisScope.clients.session;
    const namespace = `oidc-rp:${randomUUID()}`;
    const secret = "rp-synthetic-secret-for-local-testing";
    const kernel = createSessionKernel<SubjectAccessOperation>({
      redis,
      namespace,
      readSessionTtls: async () => ({ userSessionTtlSeconds: 86400, clientSessionTtlSeconds: 86400 }),
      assertOperationActive: requireSubjectAccessOperation,
    });
    const { operations } = createSubjectAccessRuntime(kernel, createSubjectAccessStore({ db: pg.db, redis }));
    const sessions = createUserSessionAuthenticationAdapter(kernel, operations);
    const fixtureIdentities = new Map<string, string>();
    let nextMobileSuffix = 1;
    async function seedIdentity(confidentialSettings: IdentityOptions["confidentialSettings"]) {
      const subjectIdentifier = randomUUID();
      const username = `oidc-${randomUUID()}`;
      const clientId = `oidc-${randomUUID()}`;
      const publicClientId = `oidc-${randomUUID()}`;
      const mobile = `+86138${String(nextMobileSuffix++).padStart(8, "0")}`;
      const sql = pg.sql;
      const [user] =
        await sql`INSERT INTO "user" (subject_identifier, username, name, mobile_phone) VALUES (${subjectIdentifier}, ${username}, 'Conformance User', ${mobile}) RETURNING id`;
      if (!user) throw new Error("Synthetic user insert did not return an id");
      await publishUserDocument(pg.db, user.id);
      await sql`INSERT INTO user_document_rebuild_state (user_id, version, status, reason_codes, dirty_at, processed_at) VALUES (${user.id}, 1, 'processed', '["user-updated"]'::jsonb, NOW(), NOW())`;
      for (const code of [clientId, publicClientId]) {
        const config = {
          protocol: ClientSsoProtocol.Oidc,
          clientType: code === publicClientId ? OidcClientType.Public : OidcClientType.Confidential,
          redirectUris: [redirectUri],
          postLogoutRedirectUris: [redirectUri],
          allowedScopes: [OidcScope.OpenId, OidcScope.Profile, OidcScope.Phone],
          ...(code === publicClientId ? {} : confidentialSettings),
        };
        await sql`INSERT INTO client (client_code, client_name, client_secret, status, is_delete, ext_attributes, sso_enabled, sso_config, sso_secret, sso_credential_id, sso_secret_updated_at) VALUES (${code}, 'Conformance synthetic client', ${`internal-${code}`}, 1, FALSE, '{}'::jsonb, TRUE, ${JSON.stringify(config)}::text::jsonb, ${code === publicClientId ? null : secret}, ${code === publicClientId ? null : randomUUID()}, ${code === publicClientId ? null : new Date().toISOString()})`;
      }
      const fixtureLoginKey = randomUUID();
      fixtureIdentities.set(fixtureLoginKey, subjectIdentifier);
      return { subjectIdentifier, username, clientId, publicClientId, secret, mobile, fixtureLoginKey };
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
            IAM_SSO_API_OIDC_NAMESPACE: `${namespace}:oidc`,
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
      async createIdentity({ publicClientAdmissionFilter, confidentialSettings }: IdentityOptions = {}) {
        const identity = await seedIdentity(confidentialSettings);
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
