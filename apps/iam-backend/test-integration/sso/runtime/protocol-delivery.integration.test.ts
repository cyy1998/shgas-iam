import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { publishUserDocument } from "@backend/documents/core/testing";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessRuntime,
  createSubjectAccessStore,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { auditLogs, clients, users } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { customSsoLocalSessionCookieName } from "@backend/platform/http/http";
import { createSsoApiApp } from "@backend/surfaces/sso/bootstrap";
import { parseSsoApiEnv } from "@backend/surfaces/sso/env";
import { ClientSsoProtocol, SubjectClaim } from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import { createTestUserSession, ssoSigningKeyJson, useSsoRedis } from "../support/sso-testkit";

const redisHarness = useSsoRedis();

const getDatabase = useDrizzlePostgresTestHarness();

test("standalone Custom SSO exchanges a Code, audits delivery and accepts the client cookie", async () => {
  const { databaseUrl, db } = getDatabase();
  const env = parseSsoApiEnv({
    NODE_ENV: "production",
    IAM_SSO_API_DATABASE_URL: databaseUrl,
    IAM_SSO_API_REDIS_URL: redisHarness().url,
    IAM_SSO_API_SSO_ORIGIN: "https://iam.example",
    IAM_SSO_API_OIDC_CURRENT_JWK_JSON: ssoSigningKeyJson().currentJwkJson,
    IAM_SSO_API_LOG_LEVEL: "silent",
  });
  const {
    clients: { session: redis },
  } = await redisHarness().openScope("sso-protocol-delivery", ["session"]);
  const { app, close } = await createSsoApiApp({ env });
  redisHarness().registerStopExecutor(close);

  const subjectIdentifier = randomUUID();
  const clientCode = "custom-delivery";
  const redirectUrl = "https://app.example/work";
  const ssoSecret = randomUUID();
  const [user] = await db
    .insert(users)
    .values({ subjectIdentifier, username: "custom-user", name: "Fixture User" })
    .returning({ id: users.id });
  if (!user) throw new Error("Could not seed the Custom SSO identity");
  await publishUserDocument(db, user.id);
  await db.insert(clients).values({
    clientCode,
    clientName: "Custom SSO delivery",
    clientSecret: randomUUID(),
    extAttributes: {},
    ssoEnabled: true,
    ssoSecret,
    ssoCredentialId: randomUUID(),
    ssoSecretUpdatedAt: new Date().toISOString(),
    ssoConfig: {
      protocol: ClientSsoProtocol.CustomSso,
      callbackEndpoints: [redirectUrl],
      validRedirectUrls: [redirectUrl],
      subjectClaims: [SubjectClaim.SubjectIdentifier],
    },
  });
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis,
    ...env.sessionKernel,
    assertOperationActive: requireSubjectAccessOperation,
  });
  const { operations } = createSubjectAccessRuntime(kernel, createSubjectAccessStore({ db: db, redis }));
  const root = await createTestUserSession(kernel, operations, subjectIdentifier);
  const authorize = await app.request(`/sso/authorize?${new URLSearchParams({ client: clientCode, redirectUrl })}`, {
    headers: { Cookie: `global_session=${root}` },
  });
  expect(authorize.status).toBe(302);
  const callback = new URL(authorize.headers.get("Location")!);
  const code = callback.searchParams.get("code");
  if (!code) throw new Error("Custom SSO authorization omitted its Code");
  expect(authorize.headers.getSetCookie()).toEqual([]);
  const exchanged = await app.request(
    "/sso/token",
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientCode}:${ssoSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code, redirect_uri: redirectUrl }),
    },
    { server: { requestIP: () => ({ address: "127.0.0.1" }) } },
  );
  expect(exchanged.status).toBe(200);
  const {
    data: { sid },
  } = await exchanged.json();
  expect(exchanged.headers.getSetCookie()).toEqual([]);

  const headers = {
    Client: clientCode,
    Cookie: `${customSsoLocalSessionCookieName(clientCode)}=${sid}`,
    "X-Forwarded-Uri": "/work",
  };
  const authz = await app.request("/sso/authz", { headers });
  const authzBody = await authz.json();
  const projection = authz.headers.get("X-User-Info");
  expect(authz.status).toBe(200);
  expect(authzBody.data).toBe(projection);
  expect(JSON.parse(Buffer.from(projection ?? "", "base64").toString())).toEqual({ version: 1, subjectIdentifier });

  const userInfo = await app.request("/sso/user-info", { headers });
  const body = await userInfo.json();
  expect(userInfo.status).toBe(200);
  expect(body.data).toEqual({ version: 5, subjectIdentifier });

  const rows = await db.select().from(auditLogs).where(eq(auditLogs.action, "auth.login.local"));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    sourceApp: "sso-api",
    outcome: "success",
    route: "/sso/token",
    details: { mode: "independent" },
    actorType: "system",
    actorSystemKey: "protocol:custom-sso",
    targetType: "subject",
    targetCode: subjectIdentifier,
  });
});
