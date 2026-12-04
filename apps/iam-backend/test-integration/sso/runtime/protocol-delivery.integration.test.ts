import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { publishUserDocument } from "@backend/documents/core/testing";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessBarrier,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@backend/identity/subject-access/redis";
import { createSubjectAccessRuntime } from "@backend/identity/subject-access/session-kernel";
import { auditLogs, clients, users } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createSsoApiApp } from "@backend/surfaces/sso/bootstrap";
import { parseSsoApiEnv } from "@backend/surfaces/sso/env";
import { ClientSsoCallbackType, ClientSsoProtocol, SubjectClaim } from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import { createTestUserSession, ssoSigningKeyJson, useSsoRedis } from "../support/sso-testkit";

const redisHarness = useSsoRedis();

const getDatabase = useDrizzlePostgresTestHarness();

test("standalone managed login appends an audit and serves the two canonical delivery routes", async () => {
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
  const clientCode = "managed-delivery";
  const redirectUrl = "https://app.example/work";
  const [user] = await db
    .insert(users)
    .values({ subjectIdentifier, username: "managed-user", name: "Fixture User" })
    .returning({ id: users.id });
  if (!user) throw new Error("Could not seed the managed delivery identity");
  await publishUserDocument(db, user.id);
  await db.insert(clients).values({
    clientCode,
    clientName: "Managed delivery",
    clientSecret: randomUUID(),
    extAttributes: {},
    ssoEnabled: true,
    ssoConfig: {
      protocol: ClientSsoProtocol.CustomSso,
      callbackType: ClientSsoCallbackType.Managed,
      validRedirectUrls: [redirectUrl],
      subjectClaims: [SubjectClaim.SubjectIdentifier],
    },
  });
  await createSubjectAccessBootstrap({ redis, random: { uuid: randomUUID } }).seedMany(
    [{ subjectIdentifier, state: "enabled" }],
    new Date(),
  );
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis,
    ...env.sessionKernel,
    assertOperationActive: requireSubjectAccessOperation,
  });
  const { operations } = createSubjectAccessRuntime(
    kernel,
    createSubjectAccessBarrier({
      clock: { nowDate: () => new Date() },
      random: { uuid: randomUUID },
      store: createRedisSubjectAccessStore({ redis }),
    }),
  );
  const root = await createTestUserSession(kernel, operations, subjectIdentifier);
  const authorize = await app.request(`/sso/authorize?${new URLSearchParams({ client: clientCode, redirectUrl })}`, {
    headers: { Cookie: `global_session=${root}` },
  });
  expect(authorize.status).toBe(302);
  const callbackUrl = authorize.headers.get("Location");
  if (!callbackUrl) throw new Error("Managed authorization omitted its callback");
  const callback = await app.request(callbackUrl);
  expect(callback.status).toBe(302);
  const localCookie = callback.headers.getSetCookie().find((value) => value.startsWith("local_"));
  if (!localCookie) throw new Error("Managed callback omitted its Local Session Cookie");

  const headers = {
    Client: clientCode,
    Cookie: localCookie.slice(0, localCookie.indexOf(";")),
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
    route: "/sso/callback",
    actorType: "system",
    actorSystemKey: "protocol:custom-sso",
    targetType: "subject",
    targetCode: subjectIdentifier,
  });
});
