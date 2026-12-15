import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { seedClient } from "@backend/platform/db/testing/seed";
import { ClientSsoProtocol, OidcClientType, OidcScope, SubjectClaim } from "@iam/contracts-core";
import { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";
import { createOpsPostgresTestHarness } from "./support/postgres-test-harness";
import { runOpsCommand } from "./support/run-ops-command";

let harness: Awaited<ReturnType<typeof createOpsPostgresTestHarness>>;
const redis = createExclusiveRedisTestHarness();
const primary = "https://primary.example.test/sso/callback";
const redirect = "https://primary.example.test/*";
const secondary = "https://secondary.example.test/sso/callback";
const pattern = "https://secondary.example.test/*";
const ssoConfig = {
  protocol: ClientSsoProtocol.CustomSso,
  callbackEndpoints: [primary],
  validRedirectUrls: [redirect],
  subjectClaims: [SubjectClaim.ProfileUsername, SubjectClaim.SubjectIdentifier].sort(),
  refreshToken: { enabled: true, accessTokenTtlSeconds: 120, ttlSeconds: 3600 },
} as const;

beforeAll(async () => {
  harness = await createOpsPostgresTestHarness();
});
afterAll(async () => {
  await redis.close();
  await harness?.close();
});
beforeEach(async () => {
  await harness.reset();
  await redis.reset();
  await seedClient(harness.db, {
    clientCode: "gds",
    clientSecret: "controlled-secret",
    ssoEnabled: true,
    ssoConfig: { ...ssoConfig, callbackEndpoints: [primary], validRedirectUrls: [redirect] },
  });
});

async function config() {
  const [row] = await harness.sql`select sso_config from client where client_code = 'gds'`;
  return row?.sso_config;
}

function change(
  mode: "add-callback" | "remove-callback",
  callback = secondary,
  target = pattern,
  expectedExitCode = 0,
  clientCode = "gds",
) {
  return runOpsCommand({
    args: ["client", mode, "--client", clientCode, "--callback", callback, "--redirect", target],
    env: { IAM_OPS_DATABASE_URL: harness.databaseUrl, IAM_OPS_REDIS_URL: redis.url },
    expectedExitCode,
  });
}

test("回调增删保留声明和刷新令牌配置，重复操作仍驱逐四个缓存键", async () => {
  const {
    clients: { writer },
    close,
  } = await redis.openScope("callbacks", ["writer"]);
  const keys = [
    "client-cache:v1:code:gds",
    "client-cache:v1:secret:controlled-secret",
    "client-cache:v1:client:gds",
    "client-cache:v1:credential:gds",
  ];
  try {
    for (const mode of ["add-callback", "remove-callback"] as const) {
      for (const changed of [true, false]) {
        for (const key of keys) await writer.set(key, "stale");
        const result = await change(mode);
        expect(result.output).toContain(`"changed":${changed}`);
        expect(result.output).not.toContain("secondary.example.test");
        expect(result.output).not.toContain("controlled-secret");
        expect(await writer.exists(...keys)).toBe(0);
        expect(await config()).toEqual(
          mode === "add-callback"
            ? {
                ...ssoConfig,
                callbackEndpoints: [primary, secondary],
                validRedirectUrls: [redirect, pattern],
              }
            : ssoConfig,
        );
      }
    }
  } finally {
    await close();
  }
}, 30_000);

test("任一列表将删空时拒绝整笔更新", async () => {
  for (const [callback, target] of [
    [primary, pattern],
    [secondary, redirect],
    [primary, redirect],
  ] as const) {
    const result = await change("remove-callback", callback, target, 2);
    expect(result.output).toContain("至少保留一条");
    expect(await config()).toEqual(ssoConfig);
  }
});

test("非 Custom SSO、非法回调和重定向模式退出 2，日志不包含原始地址", async () => {
  await seedClient(harness.db, {
    clientCode: "oidc-app",
    ssoEnabled: true,
    ssoConfig: {
      protocol: ClientSsoProtocol.Oidc,
      clientType: OidcClientType.Confidential,
      redirectUris: ["https://oidc.example.test/cb"],
      postLogoutRedirectUris: [],
      allowedScopes: [OidcScope.OpenId],
    },
  });
  const oidc = await change("add-callback", secondary, pattern, 2, "oidc-app");
  expect(oidc.output).toContain("未启用 Custom SSO");
  for (const mode of ["add-callback", "remove-callback"] as const) {
    for (const invalid of [
      "https://user:pass@gw.test/cb",
      "https://gw.test/cb#fragment",
      "https://gw.test/*",
      "ftp://gw.test/cb",
    ]) {
      const result = await change(mode, invalid, pattern, 2);
      expect(result.output).toContain("--callback");
      expect(result.output).not.toContain("gw.test");
    }
    const result = await change(mode, secondary, "https://secondary.example.test/*/nested", 2);
    expect(result.output).toContain("--redirect");
    expect(result.output).not.toContain("secondary.example.test");
  }
  expect(await config()).toEqual(ssoConfig);
}, 30_000);

test("并发登记在行锁下合并并规范化排序", async () => {
  const other = "https://third.example.test/sso/callback";
  const otherPattern = "https://third.example.test/*";
  await Promise.all([change("add-callback"), change("add-callback", other, otherPattern)]);
  expect(await config()).toEqual({
    ...ssoConfig,
    callbackEndpoints: [primary, secondary, other],
    validRedirectUrls: [redirect, pattern, otherPattern],
  });
}, 30_000);
