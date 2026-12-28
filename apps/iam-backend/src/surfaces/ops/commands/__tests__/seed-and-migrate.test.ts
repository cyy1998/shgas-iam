import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientSsoProtocol, OrganizationType, SubjectClaim, UserType } from "@iam/contracts-core";
import { run as runDbMigrate } from "../db-migrate";
import { run as runSeedInit, type SeedPipelineCompositions } from "../seed/seed-init";
import { run as runSeedReset } from "../seed/seed-reset";
import { createRecordingContext } from "./recording-context";

const baseEnv = {
  IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON: JSON.stringify({ v1: "ab".repeat(32) }),
  IAM_OPS_DATABASE_URL: "postgresql://iam:iam@127.0.0.1:5432/iam",
  IAM_OPS_REDIS_URL: "redis://127.0.0.1:6379/0",
  IAM_OPS_MIGRATIONS_FOLDER: "/opt/shgas-iam/migrations",
  IAM_INITIAL_ADMIN_PASSWORD: "controlled-ADMIN_PASSWORD",
  IAM_INITIAL_IAM_CLIENT_SECRET: "controlled-IAM_CLIENT_SECRET",
  IAM_INITIAL_IAM_SSO_SECRET: "controlled-IAM_SSO_SECRET",
  IAM_INITIAL_ADMIN_CLIENT_SECRET: "controlled-ADMIN_CLIENT_SECRET",
  IAM_INITIAL_ADMIN_SSO_SECRET: "controlled-ADMIN_SSO_SECRET",
  IAM_INITIAL_GDS_CLIENT_SECRET: "controlled-GDS_CLIENT_SECRET",
  IAM_INITIAL_GDS_SSO_SECRET: "controlled-GDS_SSO_SECRET",
};

let seedDir: string;
let validSeedInput: string;
let invalidSeedInput: string;
beforeAll(() => {
  seedDir = mkdtempSync(join(tmpdir(), "iam-seed-reset-unit-"));
  validSeedInput = join(seedDir, "valid-seed.json");
  invalidSeedInput = join(seedDir, "invalid-seed.json");
  writeFileSync(
    validSeedInput,
    JSON.stringify({
      admin: { username: "controlled-admin", name: "受控管理员", userType: UserType.External },
      organization: {
        orgCode: "controlled-root",
        orgName: "受控组织",
        orgType: OrganizationType.Virtual,
        isEntity: false,
        isVirtual: true,
      },
      position: { posCode: "controlled-operator", posName: "受控维护岗位" },
      adminRoleName: "IAM 管理员",
      clients: ["iam", "iam-admin", "gds"].map((clientCode) => ({
        clientCode,
        clientName: clientCode,
        url: "http://approved.test:18031/",
        ssoConfig: {
          protocol: ClientSsoProtocol.CustomSso,
          callbackEndpoints: ["https://iam.example/iam-admin/sso/callback"],
          validRedirectUrls: ["http://approved.test:18031/*"],
          subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileUsername, SubjectClaim.IamAuthorization],
        },
      })),
    }),
  );
  writeFileSync(invalidSeedInput, JSON.stringify({ admin: {} }));
});
afterAll(() => {
  rmSync(seedDir, { recursive: true, force: true });
});

interface PipelineSpy {
  order: string[];
  fail: Set<string>;
}

function pipelineCompositions(spy: PipelineSpy): SeedPipelineCompositions {
  const phase = (name: string) => async (_args: string[], context: { exitCode?: number | string | null }) => {
    spy.order.push(name);
    if (spy.fail.has(name)) context.exitCode = 1;
  };
  return {
    initialize: async () => {
      spy.order.push("initialize");
      if (spy.fail.has("initialize")) throw new Error("initialization failed");
    },
    drain: () => ({
      baseline: async () => ({ userDocumentFailed: 0, organizationDocumentFailed: 0 }),
      waitUntilDrained: async () => {
        spy.order.push("drain");
        if (spy.fail.has("drain")) throw new Error("drain failed");
        return { userDocumentFailed: 0, organizationDocumentFailed: 0 };
      },
      close: async () => {},
    }),
    userDocumentVerify: phase("user-verify"),
    organizationDocumentVerify: phase("org-verify"),
  };
}

describe("ops db migrate", () => {
  test("透传连接、迁移目录、pepper 与取消信号，并把命令 deadline 对齐为 SQL 超时", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const context = createRecordingContext(baseEnv);
    await runDbMigrate(
      ["--deadline-ms", "120000"],
      async (options) => {
        calls.push(options);
        return { total: 54 };
      },
      context,
    );
    expect(context.exitCode).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      databaseUrl: "postgresql://iam:iam@127.0.0.1:5432/iam",
      migrationsFolder: "/opt/shgas-iam/migrations",
      clientSsoSecretPeppers: { activeKeyVersion: "v1", peppers: new Map([["v1", Buffer.alloc(32, 0xab)]]) },
      statementTimeoutMs: 120_000,
    });
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  test("缺少 IAM_OPS_MIGRATIONS_FOLDER 时失败退出码 1", async () => {
    const context = createRecordingContext({ ...baseEnv, IAM_OPS_MIGRATIONS_FOLDER: undefined });
    await runDbMigrate([], async () => ({ total: 0 }), context);
    expect(context.exitCode).toBe(1);
  });

  test("非法 --deadline-ms 退出码 2", async () => {
    const context = createRecordingContext(baseEnv);
    await runDbMigrate(["--deadline-ms", "0"], async () => ({ total: 0 }), context);
    expect(context.exitCode).toBe(2);
  });

  test("迁移执行失败退出码 1", async () => {
    const context = createRecordingContext(baseEnv);
    await runDbMigrate(
      [],
      async () => {
        throw new Error("relation missing");
      },
      context,
    );
    expect(context.exitCode).toBe(1);
  });
});

describe("ops seed init", () => {
  test("未配置 Redis 时仍可按序执行初始化、等待回填与双核验", async () => {
    const spy: PipelineSpy = { order: [], fail: new Set() };
    const { IAM_OPS_REDIS_URL, ...withoutRedis } = baseEnv;
    const context = createRecordingContext(withoutRedis);
    await runSeedInit(["--input", validSeedInput], pipelineCompositions(spy), context);
    expect(context.exitCode).toBeUndefined();
    expect(spy.order).toEqual(["initialize", "drain", "user-verify", "org-verify"]);
  });

  test("缺少 --input 退出码 2 且不进入管线", async () => {
    const spy: PipelineSpy = { order: [], fail: new Set() };
    const context = createRecordingContext(baseEnv);
    await runSeedInit([], pipelineCompositions(spy), context);
    expect(context.exitCode).toBe(2);
    expect(context.stderrLines[0]).toContain("--input");
    expect(spy.order).toEqual([]);
  });

  test("初始化阶段失败后不再轮询或核验", async () => {
    const spy: PipelineSpy = { order: [], fail: new Set(["initialize"]) };
    const context = createRecordingContext(baseEnv);
    await runSeedInit(["--input", validSeedInput], pipelineCompositions(spy), context);
    expect(context.exitCode).toBe(1);
    expect(spy.order).toEqual(["initialize"]);
  });

  test("等待回填发现最终失败 job 时退出码 1 且不核验", async () => {
    const spy: PipelineSpy = { order: [], fail: new Set(["drain"]) };
    const context = createRecordingContext(baseEnv);
    await runSeedInit(["--input", validSeedInput], pipelineCompositions(spy), context);
    expect(context.exitCode).toBe(1);
    expect(spy.order).toEqual(["initialize", "drain"]);
  });

  test("用户文档核验失败时不再核验组织文档", async () => {
    const spy: PipelineSpy = { order: [], fail: new Set(["user-verify"]) };
    const context = createRecordingContext(baseEnv);
    await runSeedInit(["--input", validSeedInput], pipelineCompositions(spy), context);
    expect(context.exitCode).toBe(1);
    expect(spy.order).toEqual(["initialize", "drain", "user-verify"]);
  });
});

describe("ops seed reset", () => {
  function resetCompositions(spy: PipelineSpy, truncate: () => Promise<void> = async () => {}) {
    return {
      ...pipelineCompositions(spy),
      truncateApplicationData: async (options: { databaseUrl: string; signal?: AbortSignal }) => {
        spy.order.push(`truncate:${options.databaseUrl}:${options.signal instanceof AbortSignal}`);
        await truncate();
        return {
          truncatedTables: ["client", "user"],
          restoredResponsibilityTypes: ["head", "supervising"],
          restoredSystemConfigSections: [],
        };
      },
    };
  }

  test("缺少 --confirm 退出码 2 且不清库", async () => {
    const spy: PipelineSpy = { order: [], fail: new Set() };
    const context = createRecordingContext(baseEnv);
    await runSeedReset(["--input", validSeedInput], resetCompositions(spy), context);
    expect(context.exitCode).toBe(2);
    expect(context.stderrLines[0]).toContain("--confirm");
    expect(spy.order).toEqual([]);
  });

  test("缺少 --input 退出码 2 且不清库（契约语义：清空后必须重导）", async () => {
    const spy: PipelineSpy = { order: [], fail: new Set() };
    const context = createRecordingContext(baseEnv);
    await runSeedReset(["--confirm"], resetCompositions(spy), context);
    expect(context.exitCode).toBe(2);
    expect(context.stderrLines[0]).toContain("--input");
    expect(spy.order).toEqual([]);
  });

  test("种子文件不合法时退出码 2 且不清库（先校验再破坏）", async () => {
    const spy: PipelineSpy = { order: [], fail: new Set() };
    const context = createRecordingContext(baseEnv);
    await runSeedReset(["--confirm", "--input", invalidSeedInput], resetCompositions(spy), context);
    expect(context.exitCode).toBe(2);
    expect(context.stderrLines[0]).toContain("未通过校验");
    expect(spy.order).toEqual([]);
  });

  test("机密缺失时退出码 2 且不清库", async () => {
    const spy: PipelineSpy = { order: [], fail: new Set() };
    const { IAM_INITIAL_ADMIN_PASSWORD, ...withoutAdminPassword } = baseEnv;
    const context = createRecordingContext(withoutAdminPassword);
    await runSeedReset(["--confirm", "--input", validSeedInput], resetCompositions(spy), context);
    expect(context.exitCode).toBe(2);
    expect(spy.order).toEqual([]);
  });

  test("重导运行配置（如 Redis）缺失时退出码 2 且不清库", async () => {
    const spy: PipelineSpy = { order: [], fail: new Set() };
    const { IAM_OPS_REDIS_URL, ...withoutRedis } = baseEnv;
    const context = createRecordingContext(withoutRedis);
    await runSeedReset(["--confirm", "--input", validSeedInput], resetCompositions(spy), context);
    expect(context.exitCode).toBe(2);
    expect(context.stderrLines.some((line) => line.includes("拒绝清库"))).toBe(true);
    expect(spy.order).toEqual([]);
  });

  test.each(["3", "32", "bad"])("IAM_OPS_PASSWORD_HASH_ROUNDS=%s 不清库", async (rounds) => {
    const spy: PipelineSpy = { order: [], fail: new Set() };
    const context = createRecordingContext({ ...baseEnv, IAM_OPS_PASSWORD_HASH_ROUNDS: rounds });
    await runSeedReset(["--confirm", "--input", validSeedInput], resetCompositions(spy), context);
    expect(context.exitCode).toBe(2);
    expect(context.stderrLines.join("")).toContain("IAM_OPS_PASSWORD_HASH_ROUNDS");
    expect(spy.order).toEqual([]);
  });

  test("校验通过后清空并传导取消信号，随后执行完整重导管线", async () => {
    const spy: PipelineSpy = { order: [], fail: new Set() };
    const context = createRecordingContext({ ...baseEnv, NODE_ENV: "production" });
    await runSeedReset(["--confirm", "--input", validSeedInput], resetCompositions(spy), context);
    expect(context.exitCode).toBeUndefined();
    expect(spy.order).toEqual([
      "truncate:postgresql://iam:iam@127.0.0.1:5432/iam:true",
      "initialize",
      "drain",
      "user-verify",
      "org-verify",
    ]);
  });

  test("清空失败退出码 1 且不重导", async () => {
    const spy: PipelineSpy = { order: [], fail: new Set() };
    const context = createRecordingContext(baseEnv);
    await runSeedReset(
      ["--confirm", "--input", validSeedInput],
      resetCompositions(spy, async () => {
        throw new Error("locked");
      }),
      context,
    );
    expect(context.exitCode).toBe(1);
    expect(spy.order).toHaveLength(1);
  });
});
