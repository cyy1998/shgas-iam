import { expect, test } from "bun:test";
import { publishUserDocument } from "@backend/documents/core/testing";
import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import { createClientSnapshotRepository } from "@backend/platform/db/client-snapshot";
import { clients, userDocuments, users } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  ClientSsoCallbackType,
  ClientSsoConfigSchema,
  ClientSsoProtocol,
  CommonErrorCode,
  SubjectClaim,
  UserType,
} from "@iam/contracts-core";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import { customSsoFixture as fixture, useSsoRedis } from "../support/sso-testkit";

const redisHarness = useSsoRedis();

const getDatabase = useDrizzlePostgresTestHarness();

const client = "expense";
const redirectUrl = "https://app.example/callback";
const authorization = `/sso/authorize?${new URLSearchParams({ client, redirectUrl, state: "opaque" })}`;
const policy = {
  admissionEnabled: true,
  admissionFilter: { field: "userType", op: "eq", value: UserType.Formal },
};

async function admissionFixture({ callbackType = ClientSsoCallbackType.Business, admissionEnabled = true } = {}) {
  const resources = createTestResourceCleanupStack();
  const close = redisHarness().registerStopExecutor(resources.close);
  try {
    const { db } = getDatabase();
    const scope = await redisHarness().openScope("custom-sso-admission", ["snapshots"]);
    resources.registerCleanup(scope.close);
    const snapshots = createClientSnapshots({
      redis: scope.clients.snapshots,
      source: createClientSnapshotRepository(db),
    });
    const f = await fixture(redisHarness(), {
      admission: createApplicationAdmissionEvaluator(db),
      clients: snapshots.client,
    });
    resources.registerCleanup(f.close);
    await db.insert(clients).values({
      clientCode: client,
      clientName: "费用报销",
      clientSecret: "internal-client-secret",
      extAttributes: {},
      ...policy,
      admissionEnabled,
      ssoEnabled: true,
      ssoConfig: ClientSsoConfigSchema.parse({
        protocol: ClientSsoProtocol.CustomSso,
        callbackType,
        validRedirectUrls: [redirectUrl],
        subjectClaims: [SubjectClaim.SubjectIdentifier],
        ...(callbackType === ClientSsoCallbackType.Business ? { callbackEndpoint: redirectUrl } : {}),
      }),
    });
    await db.insert(users).values({
      id: 1,
      subjectIdentifier: f.subjectIdentifier,
      username: "admission-test",
      name: "测试用户",
      userType: UserType.External,
    });
    async function authorize(root?: string) {
      return await f.app.request(`https://internal.example${authorization}`, {
        headers: {
          ...(root ? { Cookie: `global_session=${root}` } : {}),
          "X-Request-Id": "req-custom-admission",
          "X-Trace-Id": "trace-custom-admission",
        },
      });
    }
    async function enablePolicy() {
      await db.update(clients).set({ admissionEnabled: true }).where(eq(clients.clientCode, client));
      await snapshots.invalidateClient(client);
    }
    return { ...f, db, close, authorize, enablePolicy };
  } catch (error) {
    return await resources.cleanupAfterFailure(error);
  }
}

test.each([ClientSsoCallbackType.Business, ClientSsoCallbackType.Managed])(
  "%s authorization sends a nonmatching user to the same IAM entry without an application session or Code",
  async (callbackType) => {
    const f = await admissionFixture({ callbackType });
    try {
      await publishUserDocument(f.db, 1);
      const start = await f.authorize();
      const login = new URL(start.headers.get("location")!, "https://internal.example");
      const binding = start.headers.getSetCookie().find((cookie) => cookie.startsWith("custom_sso_continuation="));
      if (!binding) throw new Error("Missing Custom SSO continuation Cookie");
      const root = await f.login();
      const resume = () =>
        f.app.request(`/sso/resume${login.search}`, {
          headers: {
            Cookie: `${binding.split(";")[0]}; global_session=${root}`,
            "X-Request-Id": "req-custom-admission",
            "X-Trace-Id": "trace-custom-admission",
          },
        });
      const response = await resume();
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/portal/application-access-denied?client=expense");
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await f.scope.countRecords()).toBe(1);
      const inventory = await f.codes.independentInventory();
      expect(inventory.matching).toBe(0);
      expect(f.warnings).toContainEqual({
        event: "application.admission.denied",
        outcome: "no-match",
        protocol: "custom_sso",
        clientCode: client,
        requestId: "req-custom-admission",
        traceId: "trace-custom-admission",
      });
      const replay = await resume();
      expect(replay.status).toBe(400);
      await f.db.update(users).set({ userType: UserType.Formal }).where(eq(users.id, 1));
      const unpublished = await f.authorize(root);
      expect(unpublished.headers.get("location")).toBe("/portal/application-access-denied?client=expense");
      await publishUserDocument(f.db, 1, "2");
      const granted = await f.authorize(root);
      expect(granted.status).toBe(302);
      const callback = new URL(granted.headers.get("location")!);
      expect(callback.pathname).toBe(callbackType === ClientSsoCallbackType.Business ? "/callback" : "/sso/callback");
      expect(callback.searchParams.get("code")).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/u);
      expect(await f.scope.countRecords()).toBe(2);
    } finally {
      await f.close();
    }
  },
);

test("closed admission skips document lookup; missing and corrupt documents return a retryable result", async () => {
  const f = await admissionFixture({ admissionEnabled: false });
  try {
    const root = await f.login();
    const granted = await f.authorize(root);
    const code = new URL(granted.headers.get("location")!).searchParams.get("code")!;
    const priorGrant = await f.codes.inspectCode(client, code);
    expect(priorGrant).not.toBeNull();
    const beforeSessions = await f.operations.run((operation) =>
      f.kernel.forOperation(operation).captureSessions({ scope: { clientId: client } }),
    );
    const beforeCodeKeys = await f.codes.independentInventory();
    await f.enablePolicy();

    const missing = await f.authorize(root);
    await publishUserDocument(f.db, 1);
    await f.db
      .update(userDocuments)
      .set({
        userType: UserType.External,
        publicEmployments: [{}],
        employmentRoles: { global: [[]], clients: {} },
      })
      .where(eq(userDocuments.userId, 1));
    const corrupt = await f.authorize(root);
    for (const response of [missing, corrupt]) {
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("3");
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
      const body = await response.json();
      expect(body).toMatchObject({ code: CommonErrorCode.InternalError, message: "服务暂时不可用" });
    }
    await publishUserDocument(f.db, 1, "2");
    const denied = await f.authorize(root);
    expect(denied.headers.get("location")).toBe("/portal/application-access-denied?client=expense");
    const afterSessions = await f.operations.run((operation) =>
      f.kernel.forOperation(operation).captureSessions({ scope: { clientId: client } }),
    );
    expect(afterSessions).toEqual(beforeSessions);
    expect(await f.codes.independentInventory()).toEqual(beforeCodeKeys);
    expect(await f.codes.inspectCode(client, code)).toEqual(priorGrant);

    const exchanged = await f.app.request("/sso/token", {
      method: "POST",
      headers: {
        "X-Forwarded-For": "192.0.2.10",
        Authorization: `Basic ${Buffer.from(`${client}:business-secret`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code, redirect_uri: redirectUrl }),
    });
    expect(exchanged.status).toBe(200);
    const { data } = await exchanged.json();
    const online = await f.app.request("/sso/user-info", {
      headers: { Authorization: data.sid, Client: client },
    });
    expect(online.status).toBe(200);
  } finally {
    await f.close();
  }
});

test("matching admission never substitutes for Subject Access", async () => {
  const f = await admissionFixture();
  try {
    await f.db.update(users).set({ userType: UserType.Formal }).where(eq(users.id, 1));
    await publishUserDocument(f.db, 1);
    const root = await f.login();
    f.state.permission = "disabled";
    const blocked = await f.authorize(root);
    expect(blocked.headers.get("location")).toStartWith("/portal/login?");
    expect(await f.scope.countRecords()).toBe(1);
    expect(f.warnings).not.toContainEqual(expect.objectContaining({ event: "application.admission.denied" }));
  } finally {
    await f.close();
  }
});
