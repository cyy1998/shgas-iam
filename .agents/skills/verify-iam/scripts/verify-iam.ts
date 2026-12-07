#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runOwnedCommand } from "@iam/test-support/owned-command";
import {
  readE2EComposeRun,
  runComposeCommand,
  writeAtomicResourceRecord,
} from "../../../../e2e/system/src/runtime/compose-runtime.ts";
import {
  type E2ERunContext,
  readDeliveredSmsCode,
  readE2ERunContext,
  readE2EServiceLogs,
  resetE2EState,
} from "../../../../e2e/system/src/runtime/e2e-context.ts";
import {
  buildE2EImages,
  cleanupE2EProject,
  withE2ERuntime,
} from "../../../../e2e/system/src/runtime/e2e-runtime.ts";
import {
  accountBindingMobile,
  type SmsDeliveryTarget,
  smsBindingMobile,
  smsBindingUsername,
} from "../../../../e2e/system/src/stubs/sms-provider.ts";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(scriptDir, "../../../..");
const e2eWorkspaceRoot = join(repositoryRoot, "e2e/system");
const browserDriverPath = join(scriptDir, "browser-driver.mjs");

const expectedServices = [
  "postgres",
  "redis",
  "apisix-etcd",
  "apisix",
  "e2e-stubs",
  "worker",
  "auth-api",
  "sso-api",
  "integration-api",
  "admin-api",
  "gateway-api",
  "admin",
  "sso",
  "auth-api-internal",
  "sso-api-internal",
] as const;

const imageNames = [
  "iam-e2e-apisix",
  "iam-e2e-e2e-stubs",
  "iam-e2e-backend",
  "iam-e2e-gateway-api",
  "iam-e2e-admin",
  "iam-e2e-sso",
] as const;

interface VerifyMeta {
  schemaVersion: 1;
  launchedAt: string;
  gitHead: string;
  gitDirty: boolean;
  skipBuild: boolean;
  imageIds: Record<string, string>;
}

function usage(): never {
  console.error(`Usage: verify-iam.ts <command> [options]

Commands:
  build-images
      Build/refresh the 6 iam-e2e-*:local Docker images from the current working tree.

  launch [--skip-build] [--summary <file>]
      Launch an isolated ephemeral IAM Compose stack (iam-e2e-<uuid>), run migrations,
      seed baseline fixtures, publish APISIX routes, verify readiness, and keep it running.

  doctor --context <runtime-context.json>
      Read-only health, ownership, route, and build-revision check for a launched instance.

  reset --context <runtime-context.json>
      Restore PostgreSQL, Redis, and e2e-stubs to the seeded baseline snapshot (~2-3s).

  sms --context <runtime-context.json> --phone <mobile> --purpose <purpose> [--timeout-ms <ms>]
      Read the latest 6-digit verification code captured by e2e-stubs.

  http --context <runtime-context.json> <METHOD> <path> [--entry external|internal]
       [--header "K: V"]... [--data '<json>'] [--form "k=v"]... [--save <file>]
      Send a real HTTP request through APISIX via 127.0.0.1 + Host header (no OS DNS required).

  browser --context <runtime-context.json> --evidence-dir <dir> [--steps <steps.json>] [--entry external|internal]
      Drive real Chromium (Playwright) through a declarative JSON step plan (file or stdin)
      and capture screenshots, ARIA snapshots, network proofs, and a step transcript.

  spec --context <runtime-context.json> --spec <path> [--evidence-dir <dir>]
      Run a Playwright spec against the already-launched stack without restarting containers.

  logs --context <runtime-context.json> --service <service> [--tail <n>] [--save <file>]
      Fetch redacted structured JSON logs from a container in this exact project.

  cleanup (--context <runtime-context.json> | --project <iam-e2e-uuid>)
      Tear down ONLY the exact Compose stack and volumes for that run. Preserves all evidence.
`);
  process.exit(2);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Flag ${flag} requires a value`);
  }
  return value;
}

function getMultiFlagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag) {
      const value = args[i + 1];
      if (!value) throw new Error(`Flag ${flag} requires a value`);
      values.push(value);
      i += 1;
    }
  }
  return values;
}

function resolvePath(inputPath: string): string {
  return isAbsolute(inputPath) ? inputPath : resolve(process.cwd(), inputPath);
}

function gitStatusInfo(): { gitHead: string; gitDirty: boolean } {
  try {
    const gitHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repositoryRoot, encoding: "utf8" }).trim();
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: repositoryRoot, encoding: "utf8" }).trim();
    return { gitHead, gitDirty: status.length > 0 };
  } catch {
    return { gitHead: "unknown", gitDirty: true };
  }
}

function inspectImageIds(tag: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of imageNames) {
    try {
      result[name] = execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", `${name}:${tag}`], {
        cwd: repositoryRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      result[name] = "missing";
    }
  }
  return result;
}

function requestViaLoopback(options: {
  url: URL;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  ca?: string;
  timeoutMs?: number;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const { url, method, headers = {}, body, ca, timeoutMs = 15_000 } = options;
  const clientRequest = url.protocol === "https:" ? requestHttps : requestHttp;
  return new Promise((resolvePromise, rejectPromise) => {
    const requestHeaders: Record<string, string> = {
      Host: url.host,
      ...headers,
    };
    if (body !== undefined && !Object.keys(requestHeaders).some((k) => k.toLowerCase() === "content-length")) {
      requestHeaders["Content-Length"] = String(Buffer.byteLength(body, "utf8"));
    }
    const req = clientRequest(
      {
        hostname: "127.0.0.1",
        servername: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers: requestHeaders,
        ca,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.once("error", rejectPromise);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function summarizeContext(context: E2ERunContext, contextPath: string, meta?: VerifyMeta) {
  return {
    project: context.project,
    runId: context.runId,
    contextPath,
    artifactDirectory: context.artifactDirectory,
    origin: context.origin,
    internalOrigin: context.internalOrigin,
    wecomMobileOrigin: context.wecomMobileOrigin,
    stubsOrigin: context.stubsOrigin,
    credentials: {
      adminUsername: context.references.adminUsername,
      adminPassword: context.adminPassword,
      delegateeUsername: context.references.delegateeUsername,
      unboundUsername: context.references.unboundUsername,
      smsBindingUsername,
      smsBindingMobile,
      accountBindingMobile,
      internalApiKey: context.internalApiKey,
    },
    references: {
      organizationCode: context.references.organizationCode,
      positionCode: context.references.positionCode,
      adminClientCode: context.references.adminClientCode,
      customSsoClientCode: context.references.customSsoClientCode,
      customSsoRedirectUri: context.references.customSsoRedirectUri,
      internalClientCode: context.references.internalClientCode,
      oidcClientCode: context.references.oidcClientCode,
      oidcRedirectUri: context.references.oidcRedirectUri,
      oidcPostLogoutRedirectUri: context.references.oidcPostLogoutRedirectUri,
    },
    meta,
    cleanupCommand: `.agents/skills/verify-iam/scripts/verify-iam.ts cleanup --context ${contextPath}`,
  };
}

async function cmdLaunch(args: string[]) {
  const skipBuild = args.includes("--skip-build");
  const summaryPath = getFlagValue(args, "--summary");
  let summary: ReturnType<typeof summarizeContext> | undefined;

  await withE2ERuntime({ repositoryRoot, skipBuild, keep: true }, async (contextPath) => {
    const context = await readE2ERunContext(contextPath);
    const { gitHead, gitDirty } = gitStatusInfo();
    const meta: VerifyMeta = {
      schemaVersion: 1,
      launchedAt: new Date().toISOString(),
      gitHead,
      gitDirty,
      skipBuild,
      imageIds: inspectImageIds(skipBuild ? "local" : context.project),
    };
    const metaPath = join(dirname(contextPath), "verify-meta.json");
    await writeAtomicResourceRecord(metaPath, meta);
    summary = summarizeContext(context, contextPath, meta);
    await writeAtomicResourceRecord(join(dirname(contextPath), "launch-summary.json"), summary);
    if (summaryPath) {
      const target = resolvePath(summaryPath);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    }
  });

  if (!summary) throw new Error("Launch completed without producing a runtime summary");
  console.log("\n=== VERIFY-IAM LAUNCH SUMMARY ===");
  console.log(JSON.stringify(summary, null, 2));
}

async function cmdDoctor(args: string[]) {
  const contextArg = getFlagValue(args, "--context");
  if (!contextArg) throw new Error("doctor requires --context <runtime-context.json>");
  const contextPath = resolvePath(contextArg);
  const context = await readE2ERunContext(contextPath);
  const run = await readE2EComposeRun(context.projectDirectory, context.resourceRecordPath);
  if (run.record.project !== context.project) {
    throw new Error(`Project ownership mismatch: context=${context.project}, run=${run.record.project}`);
  }

  let meta: VerifyMeta | undefined;
  try {
    meta = JSON.parse(await readFile(join(dirname(contextPath), "verify-meta.json"), "utf8")) as VerifyMeta;
  } catch {
    meta = undefined;
  }

  const ps = await runComposeCommand(run, ["ps", "--all", "--format", "json"], { timeoutMs: 15_000 });
  if (ps.exitCode !== 0) {
    throw new Error(`docker compose ps failed for ${context.project}:\n${ps.output}`);
  }
  const containerRows = ps.output
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { Service: string; State: string; Health?: string; Image?: string });

  const serviceStatus: Record<string, { state: string; health: string; ok: boolean }> = {};
  for (const service of expectedServices) {
    const row = containerRows.find((r) => r.Service === service);
    if (!row) {
      serviceStatus[service] = { state: "missing", health: "unknown", ok: false };
    } else {
      const health = row.Health || "none";
      const ok = row.State === "running" && (health === "none" || health === "healthy");
      serviceStatus[service] = { state: row.State, health, ok };
    }
  }

  const routeChecks: Array<{ origin: string; path: string; expectedStatus: number; actualStatus: number; ok: boolean }> =
    [];
  const probeRoutes = [
    ["/portal/login", 200],
    ["/iam-admin/", 200],
    ["/api/iam/auth/capabilities", 200],
    ["/api/iam/rpc/admin.user.search", 403],
    ["/oidc/.well-known/openid-configuration", 200],
    ["/sso/.well-known/authentication-configuration", 200],
  ] as const;

  for (const origin of [context.origin, context.internalOrigin]) {
    for (const [path, expectedStatus] of probeRoutes) {
      let actualStatus = 0;
      try {
        const res = await requestViaLoopback({ url: new URL(path, origin), method: "GET", timeoutMs: 5_000 });
        actualStatus = res.status;
      } catch {
        actualStatus = 0;
      }
      routeChecks.push({ origin, path, expectedStatus, actualStatus, ok: actualStatus === expectedStatus });
    }
  }

  const wecomCa = await readFile(join(e2eWorkspaceRoot, "test-assets/wecom-mobile-cert.pem"), "utf8");
  let wecomActual = 0;
  try {
    const res = await requestViaLoopback({
      url: new URL("/sso/wechat-qr/mobile/callback", context.wecomMobileOrigin),
      method: "GET",
      ca: wecomCa,
      timeoutMs: 5_000,
    });
    wecomActual = res.status;
  } catch {
    wecomActual = 0;
  }
  routeChecks.push({
    origin: context.wecomMobileOrigin,
    path: "/sso/wechat-qr/mobile/callback",
    expectedStatus: 400,
    actualStatus: wecomActual,
    ok: wecomActual === 400,
  });

  let stubsOk = false;
  let stubsStatus = 0;
  try {
    const stubsUrl = new URL("/_stubs/sms", context.stubsOrigin);
    stubsUrl.search = new URLSearchParams({ phoneNumber: smsBindingMobile, purpose: "短信登录" }).toString();
    const res = await fetch(stubsUrl, {
      headers: { authorization: `Bearer ${context.stubsToken}` },
      signal: AbortSignal.timeout(5_000),
    });
    stubsStatus = res.status;
    stubsOk = res.status === 200;
    await res.body?.cancel();
  } catch {
    stubsOk = false;
  }

  const currentGit = gitStatusInfo();
  const warnings: string[] = [];
  if (meta && meta.gitHead !== currentGit.gitHead) {
    warnings.push(
      `HEAD moved since launch (launched=${meta.gitHead.slice(0, 8)}, current=${currentGit.gitHead.slice(0, 8)}). Rebuild images if verifying new source changes.`,
    );
  }
  if (meta?.skipBuild) {
    warnings.push(
      "Instance launched with --skip-build (reusing iam-e2e-*:local). If you edited source code, run build-images and relaunch.",
    );
  }

  let chromiumCheck: { ok: boolean; executablePath: string | null; missingLibs: string[]; fix?: string } = {
    ok: false,
    executablePath: null,
    missingLibs: [],
  };
  try {
    const exePath = execFileSync(
      "node",
      ["-e", 'const { chromium } = require("@playwright/test"); console.log(chromium.executablePath());'],
      { cwd: e2eWorkspaceRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    const lddOut = execFileSync("ldd", [exePath], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const missingLibs = lddOut
      .split(/\r?\n/u)
      .filter((line) => line.includes("=> not found"))
      .map((line) => line.trim().split(/\s+/u)[0]!)
      .filter(Boolean);
    chromiumCheck =
      missingLibs.length === 0
        ? { ok: true, executablePath: exePath, missingLibs: [] }
        : { ok: false, executablePath: exePath, missingLibs, fix: "pnpm e2e:install" };
  } catch (error) {
    chromiumCheck = {
      ok: false,
      executablePath: null,
      missingLibs: [],
      fix: `pnpm e2e:install (${error instanceof Error ? error.message : String(error)})`,
    };
  }

  const allServicesOk = Object.values(serviceStatus).every((s) => s.ok);
  const allRoutesOk = routeChecks.every((r) => r.ok);
  const ok = allServicesOk && allRoutesOk && stubsOk && chromiumCheck.ok;

  const report = {
    ok,
    project: context.project,
    origin: context.origin,
    internalOrigin: context.internalOrigin,
    wecomMobileOrigin: context.wecomMobileOrigin,
    revision: {
      launchedAt: meta?.launchedAt ?? "unknown",
      launchedGitHead: meta?.gitHead ?? "unknown",
      currentGitHead: currentGit.gitHead,
      currentGitDirty: currentGit.gitDirty,
      skipBuild: meta?.skipBuild ?? null,
    },
    services: {
      healthyCount: Object.values(serviceStatus).filter((s) => s.ok).length,
      totalCount: expectedServices.length,
      unhealthy: Object.fromEntries(Object.entries(serviceStatus).filter(([, s]) => !s.ok)),
    },
    routes: {
      passedCount: routeChecks.filter((r) => r.ok).length,
      totalCount: routeChecks.length,
      failed: routeChecks.filter((r) => !r.ok),
    },
    stubs: { ok: stubsOk, status: stubsStatus, origin: context.stubsOrigin },
    chromium: chromiumCheck,
    warnings,
  };

  console.log(JSON.stringify(report, null, 2));
  if (!ok) process.exit(1);
}

async function cmdReset(args: string[]) {
  const contextArg = getFlagValue(args, "--context");
  if (!contextArg) throw new Error("reset requires --context <runtime-context.json>");
  const context = await readE2ERunContext(resolvePath(contextArg));
  await resetE2EState(context);
  console.log(JSON.stringify({ status: "reset-complete", project: context.project }, null, 2));
}

async function cmdSms(args: string[]) {
  const contextArg = getFlagValue(args, "--context");
  const phoneNumber = getFlagValue(args, "--phone");
  const purpose = getFlagValue(args, "--purpose") as SmsDeliveryTarget["purpose"] | undefined;
  const timeoutArg = getFlagValue(args, "--timeout-ms");
  if (!contextArg || !phoneNumber || !purpose) {
    throw new Error("sms requires --context, --phone, and --purpose");
  }
  const context = await readE2ERunContext(resolvePath(contextArg));
  const code = await readDeliveredSmsCode(
    context,
    { phoneNumber, purpose },
    { timeoutMs: timeoutArg ? Number(timeoutArg) : 10_000 },
  );
  console.log(JSON.stringify({ phoneNumber, purpose, code }, null, 2));
}

async function cmdHttp(args: string[]) {
  const contextArg = getFlagValue(args, "--context");
  if (!contextArg) throw new Error("http requires --context <runtime-context.json> <METHOD> <path>");
  const entry = getFlagValue(args, "--entry") ?? "external";
  const savePath = getFlagValue(args, "--save");
  const data = getFlagValue(args, "--data");
  const headerEntries = getMultiFlagValues(args, "--header");
  const formEntries = getMultiFlagValues(args, "--form");

  // Extract positional METHOD and PATH (skipping flags and their values)
  const flagsWithValues = new Set(["--context", "--entry", "--save", "--data", "--header", "--form"]);
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (flagsWithValues.has(token)) {
      i += 1;
      continue;
    }
    if (!token.startsWith("--")) positionals.push(token);
  }
  const [method, rawPath] = positionals;
  if (!method || !rawPath) {
    throw new Error("http requires positional <METHOD> <path>, e.g. GET /api/iam/auth/capabilities");
  }

  const context = await readE2ERunContext(resolvePath(contextArg));
  const baseOrigin = entry === "internal" ? context.internalOrigin : context.origin;
  const url = rawPath.startsWith("http://") || rawPath.startsWith("https://") ? new URL(rawPath) : new URL(rawPath, baseOrigin);
  const headers: Record<string, string> = {};
  for (const item of headerEntries) {
    const colon = item.indexOf(":");
    if (colon === -1) throw new Error(`Invalid --header format (expected "Key: Value"): ${item}`);
    headers[item.slice(0, colon).trim()] = item.slice(colon + 1).trim();
  }

  let body: string | undefined;
  if (data !== undefined) {
    body = data;
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/json";
    }
  } else if (formEntries.length > 0) {
    const params = new URLSearchParams();
    for (const pair of formEntries) {
      const eq = pair.indexOf("=");
      if (eq === -1) throw new Error(`Invalid --form format (expected "k=v"): ${pair}`);
      params.append(pair.slice(0, eq), pair.slice(eq + 1));
    }
    body = params.toString();
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
  }

  const response = await requestViaLoopback({ url, method: method.toUpperCase(), headers, body });
  let parsedBody: unknown = response.body;
  try {
    parsedBody = JSON.parse(response.body);
  } catch {
    // Keep text body as-is.
  }

  const output = {
    request: { method: method.toUpperCase(), url: url.href, entry },
    status: response.status,
    headers: {
      "content-type": response.headers["content-type"],
      location: response.headers.location,
      "set-cookie": response.headers["set-cookie"],
      "x-user-info": response.headers["x-user-info"],
      "x-request-id": response.headers["x-request-id"],
    },
    body: parsedBody,
  };

  if (savePath) {
    const target = resolvePath(savePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(output, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(output, null, 2));
}

async function cmdBrowser(args: string[]) {
  const contextArg = getFlagValue(args, "--context");
  const evidenceDirArg = getFlagValue(args, "--evidence-dir");
  const stepsArg = getFlagValue(args, "--steps");
  const entry = getFlagValue(args, "--entry") ?? "external";
  if (!contextArg || !evidenceDirArg) {
    throw new Error("browser requires --context <runtime-context.json> and --evidence-dir <dir>");
  }

  const contextPath = resolvePath(contextArg);
  const evidenceDir = resolvePath(evidenceDirArg);
  await mkdir(evidenceDir, { recursive: true });

  const driverArgs = [browserDriverPath, "--context", contextPath, "--evidence-dir", evidenceDir, "--entry", entry];
  if (stepsArg) {
    driverArgs.push("--steps", resolvePath(stepsArg));
  } else {
    // Read steps JSON from stdin and write to a file inside evidenceDir for reproducibility.
    const stdinText = await new Response(Bun.stdin.stream()).text();
    const stepsCopy = join(evidenceDir, "steps-input.json");
    await writeFile(stepsCopy, stdinText, "utf8");
    driverArgs.push("--steps", stepsCopy);
  }

  const result = await runOwnedCommand({
    executable: "node",
    args: driverArgs,
    cwd: e2eWorkspaceRoot,
    inheritOutput: true,
    timeoutMs: 180_000,
    env: {
      ...process.env,
      IAM_E2E_CONTEXT_PATH: contextPath,
    },
  });
  if (result.exitCode !== 0) {
    throw new Error(`browser driver exited with code ${result.exitCode}`);
  }
}

async function cmdSpec(args: string[]) {
  const contextArg = getFlagValue(args, "--context");
  const specArg = getFlagValue(args, "--spec");
  const evidenceDirArg = getFlagValue(args, "--evidence-dir");
  if (!contextArg || !specArg) {
    throw new Error("spec requires --context <runtime-context.json> and --spec <spec-path>");
  }
  const contextPath = resolvePath(contextArg);
  const context = await readE2ERunContext(contextPath);
  const evidenceDir = evidenceDirArg ? resolvePath(evidenceDirArg) : join(context.artifactDirectory, "spec-proof");
  await mkdir(evidenceDir, { recursive: true });

  const result = await runOwnedCommand({
    executable: "node",
    args: [join(e2eWorkspaceRoot, "node_modules/@playwright/test/cli.js"), "test", specArg, "--output", evidenceDir],
    cwd: e2eWorkspaceRoot,
    inheritOutput: true,
    logFile: join(evidenceDir, "playwright-spec.log"),
    timeoutMs: 240_000,
    env: {
      ...process.env,
      DATABASE_URL: context.databaseUrl,
      IAM_E2E_BUN_EXECUTABLE: process.execPath,
      IAM_E2E_CONTEXT_PATH: contextPath,
    },
  });
  if (result.exitCode !== 0) {
    throw new Error(`Playwright spec exited with code ${result.exitCode}`);
  }
}

async function cmdLogs(args: string[]) {
  const contextArg = getFlagValue(args, "--context");
  const service = getFlagValue(args, "--service");
  const tailArg = getFlagValue(args, "--tail");
  const savePath = getFlagValue(args, "--save");
  if (!contextArg || !service) {
    throw new Error("logs requires --context <runtime-context.json> and --service <name>");
  }
  const context = await readE2ERunContext(resolvePath(contextArg));
  const logs = await readE2EServiceLogs(context, service, { tail: tailArg ? Number(tailArg) : 100 });
  if (savePath) {
    const target = resolvePath(savePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, logs, "utf8");
  }
  process.stdout.write(logs);
}

async function cmdCleanup(args: string[]) {
  const contextArg = getFlagValue(args, "--context");
  const projectArg = getFlagValue(args, "--project");
  if (!contextArg && !projectArg) {
    throw new Error("cleanup requires --context <runtime-context.json> or --project <iam-e2e-uuid>");
  }
  let project = projectArg;
  if (contextArg) {
    const context = await readE2ERunContext(resolvePath(contextArg));
    project = context.project;
  }
  if (!project) throw new Error("Could not resolve project name for cleanup");
  await cleanupE2EProject(repositoryRoot, project);
  console.log(
    JSON.stringify(
      {
        status: "exact-project-cleaned",
        project,
        note: "Containers, volumes, and project-scoped image tags removed. Proof artifacts on disk were preserved.",
      },
      null,
      2,
    ),
  );
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") usage();
  switch (command) {
    case "build-images":
      await buildE2EImages({ repositoryRoot });
      break;
    case "launch":
      await cmdLaunch(args);
      break;
    case "doctor":
      await cmdDoctor(args);
      break;
    case "reset":
      await cmdReset(args);
      break;
    case "sms":
      await cmdSms(args);
      break;
    case "http":
      await cmdHttp(args);
      break;
    case "browser":
      await cmdBrowser(args);
      break;
    case "spec":
      await cmdSpec(args);
      break;
    case "logs":
      await cmdLogs(args);
      break;
    case "cleanup":
      await cmdCleanup(args);
      break;
    default:
      usage();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});
