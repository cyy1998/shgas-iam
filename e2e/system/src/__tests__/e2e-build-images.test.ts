import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../runtime/cli.ts", import.meta.url));
const runtime = new URL("../runtime/e2e-runtime.ts", import.meta.url).href;
const buildImages = [
  "-e",
  `import { buildE2EImages } from "${runtime}"; await buildE2EImages({ repositoryRoot: process.cwd() });`,
];
const imageEnvironment = {
  IAM_E2E_POSTGRES_IMAGE: "postgres:test",
  IAM_E2E_REDIS_IMAGE: "redis:test",
  IAM_E2E_ETCD_IMAGE: "etcd:test",
  IAM_E2E_APISIX_BASE_IMAGE: "apisix:test",
  IAM_E2E_BUN_IMAGE: "bun:test",
};

async function withFakeDocker(
  use: (fixture: {
    root: string;
    capture: string;
    temporary: string;
    run: (args: string[], env?: Record<string, string>) => Promise<{ exitCode: number; stderr: string }>;
  }) => Promise<void>,
) {
  const fixture = await mkdtemp(join(tmpdir(), "iam-e2e-build-test-"));
  try {
    const root = join(fixture, "repo");
    const temporary = join(fixture, "tmp");
    const capture = join(fixture, "compose.json");
    const docker = join(fixture, "docker");
    await mkdir(root);
    await mkdir(temporary);
    await writeFile(
      docker,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const envFile = args[args.indexOf("--env-file") + 1];
fs.appendFileSync(process.env.DOCKER_CAPTURE, JSON.stringify({
  args,
  cwd: process.cwd(),
  envFileContents: fs.readFileSync(envFile, "utf8"),
  rootEntries: fs.readdirSync(process.cwd()),
  environment: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(E2E_|IAM_E2E_|COMPOSE_|DOCKER_BUILDKIT$)/.test(key))),
}) + "\\n");
if (process.env.FAIL_BUILD) {
  console.error("BuildKit example failure");
  process.exitCode = 7;
}
if (process.env.INTERRUPT_BUILD) {
  process.kill(process.ppid, process.env.INTERRUPT_BUILD);
  setInterval(() => {}, 1000);
}
`,
    );
    await chmod(docker, 0o700);
    async function run(args: string[], env: Record<string, string> = {}) {
      const child = Bun.spawn([process.execPath, ...args], {
        cwd: root,
        env: {
          PATH: `${fixture}:${process.env.PATH}`,
          TMPDIR: temporary,
          DOCKER_CAPTURE: capture,
          IAM_E2E_BUILD_CONCURRENCY: "4",
          IAM_E2E_BUILDX_CACHE: "gha",
          ...imageEnvironment,
          ...env,
        },
        stdout: "ignore",
        stderr: "pipe",
      });
      const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      return { exitCode, stderr };
    }
    await use({ root, capture, temporary, run });
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}

test.each([
  ["gha", ["gha-cache", "gha-cache-export"]],
  ["gha-ro", ["gha-cache"]],
  ["off", []],
] as const)("buildE2EImages only builds the ten images with the %s cache overlays", async (cache, overlays) => {
  await withFakeDocker(async ({ root, capture, temporary, run }) => {
    const result = await run(buildImages, { IAM_E2E_BUILDX_CACHE: cache });
    expect(result).toEqual({ exitCode: 0, stderr: "" });
    // The capture is one JSON line per Docker invocation.
    const call = JSON.parse(await readFile(capture, "utf8"));
    const project = call.args[2];
    const buildIndex = call.args.indexOf("build");
    expect(project).toMatch(/^iam-e2e-build-[0-9a-f]{32}$/u);
    expect(call.args.slice(0, buildIndex + 1)).toEqual([
      "compose",
      "--project-name",
      project,
      "--project-directory",
      root,
      "--env-file",
      expect.stringMatching(/\/empty\.env$/u),
      "--file",
      join(root, "e2e/system/docker-compose.e2e.yml"),
      ...overlays.flatMap((overlay) => ["--file", join(root, `e2e/system/docker-compose.e2e.${overlay}.yml`)]),
      "build",
    ]);
    expect(call.args.slice(buildIndex + 1).sort()).toEqual([
      "admin",
      "admin-api",
      "apisix",
      "auth-api",
      "e2e-stubs",
      "gateway-api",
      "integration-api",
      "sso",
      "sso-api",
      "worker",
    ]);
    expect(call.cwd).toBe(root);
    expect(call.envFileContents).toBe("");
    expect(call.rootEntries).toEqual([]);
    expect(call.environment).toEqual({
      ...imageEnvironment,
      IAM_E2E_BUILD_CONCURRENCY: "4",
      IAM_E2E_BUILDX_CACHE: cache,
      COMPOSE_DISABLE_ENV_FILE: "1",
      COMPOSE_PARALLEL_LIMIT: "4",
      DOCKER_BUILDKIT: "1",
      E2E_PROJECT: project,
      E2E_IMAGE_TAG: project,
      E2E_ADMIN_CLIENT_CODE: "iam-admin",
    });
    expect(await readdir(root)).toEqual([]);
    expect(await readdir(temporary)).toEqual([]);
  });
});

test("build-images reports the build error tail and cleans up after Docker fails", async () => {
  await withFakeDocker(async ({ temporary, run }) => {
    const result = await run([cli, "build-images"], { FAIL_BUILD: "1" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("E2E image build failed (exit 7)\nBuildKit example failure");
    expect(await readdir(temporary)).toEqual([]);
  });
});

test.each(["SIGINT", "SIGTERM"])("build-images cancels an in-flight build on %s", async (signal) => {
  await withFakeDocker(async ({ temporary, run }) => {
    const result = await run([cli, "build-images"], { INTERRUPT_BUILD: signal });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`E2E runtime received ${signal}`);
    expect(await readdir(temporary)).toEqual([]);
  });
});

test("build-images rejects extra CLI arguments before invoking Docker", async () => {
  await withFakeDocker(async ({ capture, run }) => {
    for (const args of [["--build-only"], ["--", "--shard=1/2"], ["--"]]) {
      const result = await run([cli, "build-images", ...args]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("build-images does not accept arguments");
    }
    expect(await Bun.file(capture).exists()).toBe(false);
  });
});

test("buildE2EImages rejects invalid build concurrency before invoking Docker", async () => {
  await withFakeDocker(async ({ capture, run }) => {
    const result = await run(buildImages, { IAM_E2E_BUILD_CONCURRENCY: "5" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("IAM_E2E_BUILD_CONCURRENCY requires an integer from 1 to 4");
    expect(await Bun.file(capture).exists()).toBe(false);
  });
});
