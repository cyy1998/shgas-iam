import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { Database, DbTransaction } from "@backend/platform/db";
import {
  authorizationCodes,
  clientSessions,
  refreshTokenFamilies,
  userSessions,
} from "@backend/platform/db/schema/public";
import { type ClientSsoConfig, ClientSsoProtocol, SubjectClaim } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { eq, sql } from "drizzle-orm";
import { oidcFixture, useSsoRedis } from "./support/sso-testkit";

const redis = useSsoRedis();
const redirectUri = "https://rp.example/callback";
const verifier = "v".repeat(43);

function prepareNextTransaction(db: Database, prepare: (tx: DbTransaction) => Promise<void>) {
  const transaction = db.transaction;
  db.transaction = (work, config) => {
    db.transaction = transaction;
    return db.transaction(async (tx) => {
      await prepare(tx);
      return work(tx);
    }, config);
  };
}

for (const protocol of ["OIDC Public", "Custom SSO"] as const) {
  const custom = protocol === "Custom SSO";

  async function grant(f: Awaited<ReturnType<typeof oidcFixture>>, refreshToken: ClientSsoConfig["refreshToken"]) {
    await f.login();
    await f.setClient((client) => {
      if (client.ssoConfig?.protocol !== ClientSsoProtocol.Oidc) throw new Error("Expected OIDC fixture");
      return {
        ...client,
        ssoConfig: custom
          ? {
              protocol: ClientSsoProtocol.CustomSso,
              callbackEndpoints: [redirectUri],
              validRedirectUrls: [redirectUri],
              subjectClaims: [SubjectClaim.SubjectIdentifier],
              refreshToken,
            }
          : { ...client.ssoConfig, refreshToken },
      };
    });
    const query = new URLSearchParams({
      client: f.clientId,
      redirectUrl: redirectUri,
      state: "rp-state",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const response = custom ? await f.request(`/sso/authorize?${query}`) : await f.authorize();
    expect(response.status).toBe(custom ? 302 : 303);
    const code = new URL(response.headers.get("location") ?? "").searchParams.get("code");
    if (!code) throw new Error("Expected code on the registered callback");
    const state = custom ? f.customState : f.oidcState;
    if (!state) throw new Error("Missing protocol state");
    const record = await state.readCode(f.clientId, code);
    if (!record) throw new Error("Missing authorization code");

    const exchange = (redirect = redirectUri, proof: string | null = verifier) => {
      const body = new URLSearchParams({ code, redirect_uri: redirect });
      if (proof !== null) body.set("code_verifier", proof);
      const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
      if (custom) headers.Authorization = `Basic ${Buffer.from(`${f.clientId}:current secret:+`).toString("base64")}`;
      else {
        body.set("client_id", f.clientId);
        body.set("grant_type", "authorization_code");
      }
      return f.request(custom ? "/sso/token" : "/oidc/token", { method: "POST", headers, body });
    };
    return { state, code, record, exchange };
  }

  test.each(["missing proof and wrong redirect", "owner", "issue time", "root deadline", "client deadline"] as const)(
    `${protocol} consumes but never issues on %s`,
    async (fault) => {
      const f = await oidcFixture(redis(), { withTokens: true, joint: true });
      try {
        const { state, record, code, exchange } = await grant(f, { enabled: true });
        if (fault === "owner")
          await state.patchCode(
            f.clientId,
            code,
            custom ? { clientCode: "other" } : { issuer: "https://peer.example" },
          );
        if (fault === "issue time") await state.patchCode(f.clientId, code, { issuedAt: record.issuedAt - 1 });
        if (fault === "owner" || fault === "issue time")
          expect(await captureRejection(state.readCode(f.clientId, code))).toMatchObject({ outcome: "corrupt" });
        const expiresAt = new Date(record.expiresAt - 1);
        if (fault === "root deadline")
          await state.db.update(userSessions).set({ expiresAt }).where(eq(userSessions.id, record.userSessionId));
        if (fault === "client deadline")
          await state.db.update(clientSessions).set({ expiresAt }).where(eq(clientSessions.id, record.clientSessionId));

        const both = fault === "missing proof and wrong redirect";
        const response = await (both ? exchange("https://rp.example/other", null) : exchange());
        expect(response.status).toBe(400);
        if (custom) {
          expect(await response.json()).toMatchObject({
            code: "COMMON.BAD_REQUEST",
            message: both ? "Code 重定向地址或回调地址不匹配" : "Code 原实例已失效",
          });
          expect(response.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
          expect(response.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
        } else {
          expect(await response.json()).toMatchObject({ error: both ? "invalid_request" : "invalid_grant" });
          expect(f.reports.at(-1)).toMatchObject({ consumption: "consumed", effect: { kind: "none" } });
        }
        expect(await state.readCode(f.clientId, code)).toBeNull();
        expect(await state.tokens()).toEqual([]);
        expect(await state.db.$count(refreshTokenFamilies)).toBe(0);
      } finally {
        await f.close();
      }
    },
  );

  test.each([
    { fault: "commit", query: null, consumption: "unknown" },
    { fault: "session lookup", query: 'from "client_session"', consumption: "consumed" },
    { fault: "token write", query: 'insert into "access_token"', consumption: "consumed" },
  ])(`${protocol} reports $consumption after a $fault failure`, async ({ query, consumption }) => {
    const f = await oidcFixture(redis(), { withTokens: true, joint: true });
    try {
      const { state, exchange } = await grant(f, { enabled: true });
      if (query) state.failQuery(query);
      else
        prepareNextTransaction(state.db, async (tx) => {
          await tx.execute(
            sql`create temporary table commit_failure (id int unique deferrable initially deferred) on commit drop`,
          );
          await tx.execute(sql`insert into commit_failure values (1), (1)`);
        });
      const response = await exchange();
      expect(response.status).toBe(503);
      if (custom) {
        expect(response.headers.get("X-IAM-Code-Consumption")).toBe(consumption);
        expect(response.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
      } else {
        expect(await response.json()).toMatchObject({ error: "temporarily_unavailable" });
        expect(f.reports.at(-1)).toMatchObject({ consumption, effect: { kind: "none" } });
      }
      expect(await state.tokens()).toEqual([]);
      expect(await state.db.$count(refreshTokenFamilies)).toBe(0);
      expect((await exchange()).status).toBe(consumption === "unknown" ? 200 : 400);
    } finally {
      await f.close();
    }
  });

  test.each([true, false])(`${protocol} consumes without issuing in the last second (refresh=%s)`, async (enabled) => {
    const f = await oidcFixture(redis(), { withTokens: true, joint: true });
    try {
      const { state, record, exchange } = await grant(f, { enabled });
      prepareNextTransaction(state.db, async (tx) => {
        await tx.execute(sql`
          with deadline as (
            update client_session set expires_at = date_trunc('milliseconds', now()) + interval '500 milliseconds'
            where id = ${record.clientSessionId} returning expires_at
          )
          update authorization_code set expires_at = deadline.expires_at,
            payload = payload || jsonb_build_object('expiresAt', extract(epoch from deadline.expires_at) * 1000)
          from deadline where client_session_id = ${record.clientSessionId}
        `);
      });
      const response = await exchange();
      if (custom) {
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ code: "AUTH.UNAUTHORIZED" });
        expect(response.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
      } else {
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: "invalid_grant" });
        expect(f.reports.at(-1)).toMatchObject({ consumption: "consumed" });
      }
      const [code] = await state.db.select().from(authorizationCodes);
      if (!code?.consumedAt) throw new Error("Expected a consumed authorization code");
      expect(code.expiresAt.getTime() - code.consumedAt.getTime()).toBe(500);
      expect(await state.tokens()).toEqual([]);
      expect(await state.db.$count(refreshTokenFamilies)).toBe(0);
    } finally {
      await f.close();
    }
  });

  test.each([
    ["root", true],
    ["root", false],
    ["client", true],
    ["client", false],
  ] as const)(`${protocol} caps issuance at the original %s deadline (refresh=%s)`, async (session, enabled) => {
    const f = await oidcFixture(redis(), { withTokens: true, joint: true });
    try {
      const { state, record, exchange } = await grant(f, { enabled });
      const expiresAt = new Date(record.expiresAt);
      if (session === "root")
        await state.db.update(userSessions).set({ expiresAt }).where(eq(userSessions.id, record.userSessionId));
      else
        await state.db.update(clientSessions).set({ expiresAt }).where(eq(clientSessions.id, record.clientSessionId));
      const response = await exchange();
      expect(response.status).toBe(200);
      const body = await response.json();
      const token = await state.readToken(custom ? body.data.sid : body.access_token);
      if (!token) throw new Error("Expected a usable Access Token");
      const remaining = Math.floor((record.expiresAt - token.issuedAt) / 1000);
      expect(custom ? body.data.ttl : body.expires_in).toBe(remaining);
      expect(token.expiresAt).toBe(enabled ? token.issuedAt + remaining * 1000 : record.expiresAt);
      if (enabled) {
        const [family] = await state.db.select().from(refreshTokenFamilies);
        expect(family?.expiresAt.getTime()).toBe(token.issuedAt + remaining * 1000);
        if (custom) expect(body.data.refreshTtl).toBe(remaining);
      }
    } finally {
      await f.close();
    }
  });

  test.each([
    { refresh: { enabled: false }, ttl: 45 },
    { refresh: { enabled: true, accessTokenTtlSeconds: 12, ttlSeconds: 25 }, ttl: 12 },
    { refresh: { enabled: true, ttlSeconds: 17 }, ttl: 17 },
  ])(`${protocol} issues the configured access lifetime of $ttl seconds`, async ({ refresh, ttl }) => {
    const f = await oidcFixture(redis(), { withTokens: true, joint: true, tokenTtlSeconds: 45 });
    try {
      const { state, exchange } = await grant(f, refresh);
      const response = await exchange();
      expect(response.status).toBe(200);
      const body = await response.json();
      const token = await state.readToken(custom ? body.data.sid : body.access_token);
      if (!token) throw new Error("Expected a usable Access Token");
      expect(token.expiresAt - token.issuedAt).toBe(ttl * 1000);
      if (custom) {
        expect(body.data).toMatchObject({
          ttl,
          state: "rp-state",
          subject: { subjectIdentifier: f.subjectIdentifier },
        });
        expect(body.data.refreshTtl).toBe(refresh.ttlSeconds);
      } else {
        expect(body).toMatchObject({
          expires_in: ttl,
          id_token: expect.any(String),
          scope: "openid profile",
        });
      }
      expect(custom ? body.data.refreshToken : body.refresh_token).toEqual(
        refresh.enabled ? expect.any(String) : undefined,
      );
      expect(await state.db.$count(refreshTokenFamilies)).toBe(refresh.enabled ? 1 : 0);
    } finally {
      await f.close();
    }
  });
}
