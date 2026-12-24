import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { issueFamily } from "@backend/identity/refresh-token-family";
import {
  clientSessions,
  oidcClientSessionIssuers,
  refreshTokenFamilies,
  refreshTokens,
  userSessions,
} from "@backend/platform/db/schema/public";
import { SsoTokenRefreshResultSchema } from "@backend/surfaces/sso/routes/sso/sso.schema";
import { ClientSsoProtocol, OidcClientType, OidcScope, SubjectClaim } from "@iam/contracts-core";
import { waitForCondition } from "@iam/test-support/external-test-resources";
import { eq, sql } from "drizzle-orm";
import { OidcCodeTokenResponseSchema, oidcFixture, useSsoRedis } from "./support/sso-testkit";

const redis = useSsoRedis();
const redirectUri = "https://rp.example/callback";

for (const protocol of ["oidc", "custom_sso"] as const) {
  const custom = protocol === "custom_sso";

  async function setup(graceWindowMs = 5000, failureEffectTimeoutMs = 1000) {
    const f = await oidcFixture(redis(), {
      withTokens: true,
      joint: true,
      refreshTokenGraceWindowMs: graceWindowMs,
      failureEffectTimeoutMs,
    });
    const state = custom ? f.customState : f.oidcState;
    if (!state) throw new Error("Missing protocol state");
    const { db } = state;
    const root = await f.login();
    function configure(asCustom: boolean) {
      const refreshToken = { enabled: true, ttlSeconds: 17 };
      return f.setClient((client) => ({
        ...client,
        ssoConfig: asCustom
          ? {
              protocol: ClientSsoProtocol.CustomSso,
              callbackEndpoints: [redirectUri],
              validRedirectUrls: [redirectUri],
              subjectClaims: [SubjectClaim.SubjectIdentifier],
              refreshToken,
            }
          : {
              protocol: ClientSsoProtocol.Oidc,
              clientType: OidcClientType.Confidential,
              redirectUris: [redirectUri],
              postLogoutRedirectUris: [],
              allowedScopes: [OidcScope.OpenId, OidcScope.Profile],
              refreshToken,
            },
      }));
    }
    await configure(custom);
    const { clientSession: binding, userSession } = await f.kernel.run(async (sessions) => {
      const parent = await sessions.resolveUserSession(root);
      if (parent.status !== "resolved") throw new Error("Missing root");
      const opened = await sessions.openClientSession(parent.value, { clientId: f.clientId, protocol });
      if (opened.status === "missing") throw new Error("Missing client session");
      return opened.value;
    });
    async function issue() {
      const refreshToken = (custom ? "cr_" : "or_") + randomBytes(32).toString("base64url");
      const family = await issueFamily(db, {
        userSessionId: binding.userSessionId,
        clientSessionId: binding.clientSessionId,
        protocol,
        clientCode: f.clientId,
        ttlSeconds: 60,
        refreshToken,
        metadata: custom
          ? {}
          : { issuer: f.issuer, scope: "openid profile", authTime: userSession.authTime, amr: userSession.amr },
      });
      if (family.kind !== "issued") throw new Error("Missing refresh family");
      return { refreshToken, familyId: family.familyId };
    }
    function refresh(bearer: string, clientId = f.clientId, asCustom = custom) {
      const secret = asCustom ? "current secret:+" : encodeURIComponent("current secret:+");
      const body = new URLSearchParams({ refresh_token: bearer });
      if (!asCustom) body.set("grant_type", "refresh_token");
      return f.request(asCustom ? "/sso/token/refresh" : "/oidc/token", {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Forwarded-For": "192.0.2.5",
        },
        body,
      });
    }
    return { ...f, store: state, binding, root, issue, refresh, configure };
  }

  async function rotated(response: Response) {
    expect(response.status).toBe(200);
    const body = await response.json();
    if (custom) {
      const value = SsoTokenRefreshResultSchema.parse(body.data);
      expect(value.refreshTtl).toBe(value.ttl);
      return { access: value.sid, refresh: value.refreshToken, ttl: value.ttl, body: value };
    }
    const value = OidcCodeTokenResponseSchema.required({ refresh_token: true }).parse(body);
    expect(value.scope).toBe("openid profile");
    return { access: value.access_token, refresh: value.refresh_token, ttl: value.expires_in, body: value };
  }

  async function rejected(response: Response, asCustom: boolean, reason: "missing" | "replayed" = "missing") {
    if (asCustom) {
      expect(response.status).toBe(401);
      expect(response.headers.get("X-IAM-Refresh-Outcome")).toBe(reason === "replayed" ? "consumed" : "missing");
      expect(response.headers.get("X-IAM-Token-Compensation")).toBe(
        reason === "replayed" ? "revoked" : "not_attempted",
      );
    } else {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_grant" });
    }
  }

  test(`${protocol} shares a single successor, isolates replay and keeps other grants usable`, async () => {
    const f = await setup();
    try {
      const { refreshToken } = await f.issue();
      const [first, retry] = await Promise.all([
        f.refresh(refreshToken).then(rotated),
        f.refresh(refreshToken).then(rotated),
      ]);
      expect(retry).toEqual(first);
      expect(first.ttl).toBe(17);
      expect(await f.store.db.$count(refreshTokens)).toBe(2);
      const current = await rotated(await f.refresh(first.refresh));
      const other = await rotated(await f.refresh((await f.issue()).refreshToken));

      f.addClient("other");
      await rejected(await f.refresh(refreshToken, "other"), custom);
      await f.configure(!custom);
      await rejected(await f.refresh(refreshToken, f.clientId, !custom), !custom);
      await f.configure(custom);
      for (const token of [first, current]) expect(await f.store.readToken(token.access)).toBeTruthy();

      await rejected(await f.refresh(refreshToken), custom, "replayed");
      for (const token of [first, current]) expect(await f.store.readToken(token.access)).toBeNull();
      await rejected(await f.refresh(current.refresh), custom);
      expect(await f.store.readToken(other.access)).toBeTruthy();
      await rotated(await f.refresh(other.refresh));
      expect((await f.kernel.run((sessions) => sessions.resolveUserSession(f.root))).status).toBe("resolved");
    } finally {
      await f.close();
    }
  });

  test(`${protocol} uses the revocation committed when another request wins after inspection`, async () => {
    const f = await setup(0);
    try {
      const { refreshToken } = await f.issue();
      f.scope.afterNext("resolveClient", async () => {
        await rotated(await f.refresh(refreshToken));
      });
      await rejected(await f.refresh(refreshToken), custom, "replayed");
      if (!custom)
        expect(f.reports.at(-1)).toMatchObject({
          consumption: "consumed",
          effect: { kind: "replay_family_revoked", status: "revoked" },
        });
      const [family] = await f.store.db.select().from(refreshTokenFamilies);
      expect(family).toMatchObject({ currentGeneration: 2, status: "revoked" });
    } finally {
      await f.close();
    }
  });

  test(`${protocol} renews the client lease only up to a near-expiry root`, async () => {
    const f = await setup();
    try {
      const { db } = f.store;
      const { userSessionId, clientSessionId } = f.binding;
      const [root] = await db
        .update(userSessions)
        .set({ expiresAt: sql`now() + interval '12 seconds'` })
        .where(eq(userSessions.id, userSessionId))
        .returning();
      await db
        .update(clientSessions)
        .set({ expiresAt: sql`now() + interval '5 seconds'` })
        .where(eq(clientSessions.id, clientSessionId));
      const { refreshToken } = await f.issue();
      const next = await rotated(await f.refresh(refreshToken));
      expect(next.ttl).toBeGreaterThan(5);
      expect(next.ttl).toBeLessThanOrEqual(12);
      if (!root) throw new Error("Missing root session");
      const deadline = root.expiresAt.getTime();
      expect((await f.scope.inspect({ kind: "userSession", id: userSessionId })).expiresAt).toBe(deadline);
      expect((await f.scope.inspect({ kind: "clientSession", id: clientSessionId })).expiresAt).toBe(deadline);
      const token = await f.store.readToken(next.access);
      const [family] = await db.select().from(refreshTokenFamilies);
      expect(token?.expiresAt).toBe(family?.expiresAt.getTime());
      expect(family?.expiresAt.getTime()).toBeLessThanOrEqual(deadline);
    } finally {
      await f.close();
    }
  });

  test(`${protocol} distinguishes rotation storage failure from delivery failure`, async () => {
    const f = await setup();
    try {
      const { refreshToken } = await f.issue();
      f.store.failQuery(custom ? 'insert into "access_token"' : 'insert into "oidc_client_session_issuer"');
      const failed = await f.refresh(refreshToken);
      expect(failed.status).toBe(503);
      if (custom) {
        expect(failed.headers.get("X-IAM-Refresh-Outcome")).toBe("unknown");
        expect(failed.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
      } else {
        expect(await failed.json()).toMatchObject({ error: "temporarily_unavailable" });
        expect(f.reports.at(-1)).toMatchObject({ consumption: "unknown", effect: { kind: "none" } });
      }
      expect(await f.store.db.$count(refreshTokens)).toBe(1);
      expect(await f.store.tokens()).toEqual([]);
      await rotated(await f.refresh(refreshToken));
      if (!custom) {
        expect(await f.store.db.select().from(oidcClientSessionIssuers)).toMatchObject([
          { clientSessionId: f.binding.clientSessionId, issuer: f.issuer },
        ]);
      }
    } finally {
      await f.close();
    }
  });

  test.each([
    { fault: "confirmed", grace: 0, status: "revoked" },
    { fault: "error", grace: 0, status: "unknown" },
    { fault: "timeout", grace: 0, status: "unknown" },
    { fault: "retry", grace: 5000, status: "not_attempted" },
  ])(`${protocol} reports $status after a failed rate-limit clear ($fault)`, async ({ fault, grace, status }) => {
    const f = await setup(grace, fault === "timeout" ? 25 : 1000);
    try {
      const { refreshToken, familyId } = await f.issue();
      const { db } = f.store;
      if (fault === "error") f.store.failQuery('update "refresh_token_family" set "status"');
      if (fault === "timeout") {
        await db.execute(sql`create function delay_revocation() returns trigger language plpgsql as $$
          begin perform pg_sleep(0.4); return NEW; end $$`);
        await db.execute(sql`create trigger slow_revoke before update of status on refresh_token_family
          for each row execute function delay_revocation()`);
      }
      if (custom) f.customState?.failAction("clientAuthClear");
      else f.oidcState.failNext("clientAuthClear");
      const response = await f.refresh(refreshToken);
      expect(response.status).toBe(503);
      if (custom) {
        expect(response.headers.get("X-IAM-Refresh-Outcome")).toBe("consumed");
        expect(response.headers.get("X-IAM-Token-Compensation")).toBe(status);
      } else {
        expect(await response.json()).toMatchObject({ error: "temporarily_unavailable" });
        expect(f.reports.at(-1)).toMatchObject({
          consumption: "consumed",
          effect: grace
            ? { kind: "refresh_delivery_retriable" }
            : { kind: "refresh_family_compensated", status, familyStatus: status },
        });
      }
      async function readFamily() {
        const [family] = await db.select().from(refreshTokenFamilies).where(eq(refreshTokenFamilies.id, familyId));
        return family;
      }
      if (fault === "timeout") {
        await waitForCondition(async () => (await readFamily())?.status === "revoked", {
          timeoutMs: 2000,
          description: "refresh family revocation after the HTTP response",
        });
      }
      expect(await readFamily()).toMatchObject({
        currentGeneration: 2,
        status: grace || fault === "error" ? "active" : "revoked",
      });
      if (grace) {
        const recovered = await rotated(await f.refresh(refreshToken));
        expect(await f.store.readToken(recovered.access)).toBeTruthy();
        expect(await db.$count(refreshTokens)).toBe(2);
      }
    } finally {
      if (fault === "timeout") await f.store.db.execute(sql`drop function if exists delay_revocation() cascade`);
      await f.close();
    }
  });
}
