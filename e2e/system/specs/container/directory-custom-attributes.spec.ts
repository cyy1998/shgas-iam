import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { UserDocumentSchema } from "@iam/contracts-core";
import type { CustomAttributeValues } from "@iam/contracts-core/custom-attributes";
import { runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { formatResourceFailure, runOwnedCommand } from "@iam/test-support/owned-command";
import type { APIResponse } from "@playwright/test";
import { expect } from "@playwright/test";
import { type AdminMutation, type AdminRpcInput, callAdminTrpcMutation } from "../../src/admin-rpc";
import { loginToAdmin } from "../../src/journeys/admin-client-journey.ts";
import { createPkceS256Pair, receiveOidcAuthorizationCallback } from "../../src/journeys/oidc-rp.ts";
import { startE2EWorker, stopE2EWorker } from "../../src/runtime/e2e-context.ts";
import { test as gatewayTest } from "../../src/runtime/e2e-test.ts";

const publicationTimeoutMs = 45_000;
const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));
const attributes = [
  { entityType: "user", code: "on_call", displayName: "On call", valueType: "boolean" },
  { entityType: "organization", code: "cost_center", displayName: "Cost center", valueType: "number" },
  { entityType: "position", code: "work_areas", displayName: "Work areas", valueType: "text_list" },
] as const;

type AttributeProfile = {
  customAttributes?: CustomAttributeValues;
  employments?: readonly {
    isPrimary: boolean;
    organization: { code: string; customAttributes?: CustomAttributeValues };
    position: { code: string; customAttributes?: CustomAttributeValues };
  }[];
};

type RunWithStoppedWorker = (
  observeMissedWake: (dropWake: (code: string) => Promise<void>) => Promise<void>,
) => Promise<void>;

const test = gatewayTest.extend<{ withStoppedWorker: RunWithStoppedWorker }>({
  withStoppedWorker: [
    async ({ runtime }, use) => {
      const controller = new AbortController();
      let inFlight: Promise<void> | undefined;
      let restoreRequired = false;
      async function runDuringTest(operation: () => Promise<unknown>) {
        controller.signal.throwIfAborted();
        const command = operation().then(() => undefined);
        inFlight = command;
        try {
          await command;
        } finally {
          inFlight = undefined;
        }
      }

      try {
        await use(async (observeMissedWake) => {
          restoreRequired = true;
          await runDuringTest(() => stopE2EWorker(runtime));
          await observeMissedWake((code) =>
            runDuringTest(async () => {
              const result = await runOwnedCommand({
                executable: process.env.IAM_E2E_BUN_EXECUTABLE || "bun",
                args: ["--no-env-file", "src/faults/drop-user-attribute-wake.ts", code],
                cwd: workspaceRoot,
                env: { ...process.env, DATABASE_URL: runtime.databaseUrl, IAM_E2E_REDIS_URL: runtime.redisUrl },
                signal: controller.signal,
                timeoutMs: 25_000,
              });
              if (result.exitCode !== 0) throw new Error(`E2E could not drop User Document wake:\n${result.output}`);
            }),
          );
          await runDuringTest(() => startE2EWorker(runtime));
          restoreRequired = false;
        });
      } finally {
        // Playwright can begin teardown while the test body is still running.
        await runWithOwnedTestResources(async ({ registerCleanup }) => {
          if (restoreRequired) registerCleanup(() => startE2EWorker(runtime));
          const pending = inFlight;
          controller.abort(new Error("Playwright ended the directory attribute test during Worker recovery"));
          // Settle any issued stop/start before attempting recovery.
          await pending;
        }).catch(throwFormattedResourceFailure);
      }
    },
    { timeout: 60_000 },
  ],
});

test("directory attributes follow Admin writes and Worker publication across Internal, OIDC and Custom SSO", async ({
  runtime,
  page,
  request,
  withStoppedWorker,
}) => {
  const origin = runtime.origin;
  const adminUsername = runtime.references.adminUsername;
  const adminPassword = runtime.adminPassword;
  const organizationCode = runtime.references.organizationCode;
  const positionCode = runtime.references.positionCode;
  const internalApiKey = runtime.internalApiKey;
  const oidcClient = runtime.references.oidcClientCode;
  const oidcRedirectUri = runtime.references.oidcRedirectUri;
  const businessClient = `${runtime.references.customSsoClientCode}-business`;
  const businessRedirectUri = `${origin}/e2e/business/landing?view=profile`;
  const expectedAttributes = {
    user: { on_call: false },
    organization: { cost_center: 0 },
    position: { work_areas: ["east", "west"] },
  };
  const omitted = { user: undefined, organization: undefined, position: undefined };

  function selectAttributes(profile: AttributeProfile) {
    const employment = profile.employments?.find(
      ({ organization, position }) => organization.code === organizationCode && position.code === positionCode,
    );
    expect(employment?.isPrimary).toBe(true);
    return {
      user: profile.customAttributes,
      organization: employment?.organization.customAttributes,
      position: employment?.position.customAttributes,
    };
  }

  async function mutate<Path extends AdminMutation>(procedure: Path, input: AdminRpcInput<NoInfer<Path>>) {
    const result: unknown = await callAdminTrpcMutation(page.request, procedure, input);
    expect(result).toMatchObject({ changed: true });
  }

  async function readInternal() {
    const response = await request.get(`/api/iam/internal/users/${encodeURIComponent(adminUsername)}`, {
      headers: { apikey: internalApiKey },
    });
    return UserDocumentSchema.parse((await successfulJson(response)).data);
  }

  async function authorizeOidc(scope: string): Promise<string> {
    const pkce = createPkceS256Pair();
    const state = randomUUID();
    const authorize = new URL("/oidc/auth", origin);
    authorize.search = new URLSearchParams({
      client_id: oidcClient,
      redirect_uri: oidcRedirectUri,
      response_type: "code",
      scope,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      nonce: state,
      state,
    }).toString();
    await page.goto(authorize.href);
    const { code } = receiveOidcAuthorizationCallback(page.url(), { redirectUri: oidcRedirectUri, state });
    const tokenResponse = await request.post("/oidc/token", {
      form: {
        client_id: oidcClient,
        grant_type: "authorization_code",
        code,
        code_verifier: pkce.verifier,
        redirect_uri: oidcRedirectUri,
      },
    });
    const tokens = await successfulJson(tokenResponse);
    expect(tokens).toMatchObject({ scope, access_token: expect.any(String), id_token: expect.any(String) });
    const idToken = JSON.parse(Buffer.from(tokens.id_token.split(".")[1], "base64url").toString("utf8"));
    expect(idToken).toMatchObject({ sub: subjectIdentifier });
    expect(idToken).not.toHaveProperty("iam:custom_attributes");
    expect(idToken).not.toHaveProperty("iam:employments");
    return tokens.access_token;
  }

  async function oidcClaims(accessToken: string) {
    const response = await request.get("/oidc/me", { headers: { Authorization: `Bearer ${accessToken}` } });
    return await successfulJson(response);
  }

  async function readOidc(accessToken: string) {
    const claims = await oidcClaims(accessToken);
    expect(claims).toMatchObject({ sub: subjectIdentifier, preferred_username: adminUsername });
    return selectAttributes({
      customAttributes: claims["iam:custom_attributes"],
      employments: claims["iam:employments"],
    });
  }

  async function exchangeBusinessCode() {
    const state = randomUUID();
    const authorize = new URL("/sso/authorize", origin);
    authorize.search = new URLSearchParams({
      client: businessClient,
      redirectUrl: businessRedirectUri,
      state,
    }).toString();
    await page.goto(authorize.href);
    await expect(page).toHaveURL(
      (url) => url.origin === origin && url.pathname === "/e2e/business/callback" && url.searchParams.has("code"),
    );
    const callback = new URL(page.url());
    expect(callback.searchParams.get("state")).toBe(state);
    const code = callback.searchParams.get("code");
    if (!code) throw new Error("Business callback did not contain a Code");
    const response = await request.post("/sso/token", {
      headers: {
        Authorization: `Basic ${Buffer.from(`${businessClient}:e2e-business-secret-local-only`).toString("base64")}`,
      },
      form: { code, redirect_uri: businessRedirectUri },
    });
    const result = (await successfulJson(response)).data;
    expect(result).toMatchObject({ sid: expect.any(String) });
    return result;
  }

  async function readCustomSso(sid: string) {
    const response = await request.get("/api/iam/sso/user-info", {
      headers: { Authorization: sid, Client: businessClient },
    });
    return (await successfulJson(response)).data;
  }

  await loginToAdmin({ page, origin, adminUsername, adminPassword });
  const previous = await readInternal();
  const subjectIdentifier = previous.subjectIdentifier;
  expect(previous.username).toBe(adminUsername);
  expect(selectAttributes(previous)).toStrictEqual(omitted);

  await test.step("Save definitions and values through Admin and wait for Internal publication", async () => {
    for (const definition of attributes) await mutate("admin.customAttribute.create", definition);
    await mutate("admin.user.update", {
      username: adminUsername,
      data: { customAttributes: expectedAttributes.user },
    });
    await mutate("admin.organization.update", {
      orgCode: organizationCode,
      data: { customAttributes: expectedAttributes.organization },
    });
    await mutate("admin.position.update", {
      posCode: positionCode,
      data: { customAttributes: expectedAttributes.position },
    });
    await expect
      .poll(async () => selectAttributes(await readInternal()), { timeout: publicationTimeoutMs })
      .toStrictEqual(expectedAttributes);
  });

  await test.step("Request profile, user attributes and employment attributes separately", async () => {
    expect(await oidcClaims(await authorizeOidc("openid profile"))).toStrictEqual({
      sub: subjectIdentifier,
      preferred_username: adminUsername,
      name: previous.name,
    });
    expect(await oidcClaims(await authorizeOidc("openid iam:custom_attributes"))).toStrictEqual({
      sub: subjectIdentifier,
      "iam:custom_attributes": expectedAttributes.user,
    });
    const employmentClaims = await oidcClaims(await authorizeOidc("openid iam:employments"));
    expect(employmentClaims).toStrictEqual({ sub: subjectIdentifier, "iam:employments": expect.any(Array) });
    expect(selectAttributes({ employments: employmentClaims["iam:employments"] })).toStrictEqual({
      ...expectedAttributes,
      user: undefined,
    });
  });

  const accessToken = await authorizeOidc("openid profile iam:custom_attributes iam:employments");
  const before =
    await test.step("Deliver published values through OIDC UserInfo and both Custom SSO endpoints", async () => {
      await expect
        .poll(() => readOidc(accessToken), { timeout: publicationTimeoutMs })
        .toStrictEqual(expectedAttributes);
      const exchange = await exchangeBusinessCode();
      expect(exchange.subject).toMatchObject({ version: 5, subjectIdentifier, profile: { username: adminUsername } });
      expect(selectAttributes(exchange.subject.profile)).toStrictEqual(expectedAttributes);
      expect(await readCustomSso(exchange.sid)).toStrictEqual(exchange.subject);
      return exchange;
    });

  await test.step("Disable the definitions and observe omission after Worker republishes", async () => {
    for (const { entityType, code } of attributes) {
      await mutate("admin.customAttribute.setEnabled", { entityType, code, enabled: false });
    }
    await expect
      .poll(
        async () => {
          const document = await readInternal();
          expect(document.subjectIdentifier).toBe(subjectIdentifier);
          return selectAttributes(document);
        },
        { timeout: publicationTimeoutMs },
      )
      .toStrictEqual(omitted);
    await expect.poll(() => readOidc(accessToken), { timeout: publicationTimeoutMs }).toStrictEqual(omitted);
    const userInfo = await readCustomSso(before.sid);
    expect(userInfo).toMatchObject({ version: 5, subjectIdentifier, profile: { username: adminUsername } });
    expect(selectAttributes(userInfo.profile)).toStrictEqual(omitted);
    const exchange = await exchangeBusinessCode();
    expect(exchange.subject).toStrictEqual(userInfo);
  });

  await test.step("Repair a missed wake and republish the retained user attribute", async () => {
    const { entityType, code } = attributes[0];
    await withStoppedWorker(async (dropWake) => {
      await mutate("admin.customAttribute.setEnabled", { entityType, code, enabled: true });
      await dropWake(code);
      expect(selectAttributes(await readInternal())).toStrictEqual(omitted);
    });

    const restored = { ...omitted, user: expectedAttributes.user };
    await expect
      .poll(async () => selectAttributes(await readInternal()), { timeout: publicationTimeoutMs })
      .toStrictEqual(restored);
    await expect.poll(() => readOidc(accessToken), { timeout: publicationTimeoutMs }).toStrictEqual(restored);
    await expect
      .poll(async () => selectAttributes((await readCustomSso(before.sid)).profile), { timeout: publicationTimeoutMs })
      .toStrictEqual(restored);
    const userInfo = await readCustomSso(before.sid);
    expect(userInfo).toMatchObject({ version: 5, subjectIdentifier, profile: { username: adminUsername } });
    const exchange = await exchangeBusinessCode();
    expect(exchange.subject).toStrictEqual(userInfo);
  });
});

function throwFormattedResourceFailure(error: unknown): never {
  // Playwright serializes the message but omits AggregateError.errors.
  if (error instanceof AggregateError) throw new AggregateError(error.errors, formatResourceFailure(error));
  throw error;
}

async function successfulJson(response: APIResponse) {
  expect(response.status(), response.url()).toBe(200);
  return await response.json();
}
