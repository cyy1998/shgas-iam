import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatResourceFailure, runOwnedCommand } from "../../../../scripts/owned-command.ts";
import { readE2ERunContext } from "./e2e-context.ts";
import { runManagedAcceptance } from "./managed-acceptance.ts";
import { captureE2EInterruptions } from "./signals.ts";

const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));
const repositoryRoot = resolve(workspaceRoot, "../..");

export function parsePlaywrightArguments(args: string[]) {
  const boundary = args.indexOf("--");
  const options = args.slice(0, boundary === -1 ? args.length : boundary);
  const runtime = {
    skipBuild: options.includes("--skip-build"),
    keep: options.includes("--keep"),
  };
  const playwright = options.filter((arg) => arg !== "--skip-build" && arg !== "--keep");
  if (boundary !== -1) playwright.push(...args.slice(boundary));
  return { runtime, playwright };
}

async function runContainerPlaywright(args: string[]) {
  const { withE2ERuntime } = await import("./e2e-runtime.ts");
  const { runtime, playwright } = parsePlaywrightArguments(args);
  await withE2ERuntime({ repositoryRoot, ...runtime }, async (contextPath, signal) => {
    const context = await readE2ERunContext(contextPath);
    console.log(`[e2e] Runtime ${context.project}; context ${contextPath}`);
    const result = await runOwnedCommand({
      executable: "node",
      args: [join(workspaceRoot, "node_modules/@playwright/test/cli.js"), "test", ...playwright],
      cwd: workspaceRoot,
      inheritOutput: true,
      logFile: join(context.artifactDirectory, "playwright.log"),
      signal,
      env: {
        ...process.env,
        DATABASE_URL: context.databaseUrl,
        IAM_E2E_BUN_EXECUTABLE: process.execPath,
        IAM_E2E_CONTEXT_PATH: contextPath,
        PLAYWRIGHT_LAST_RUN_OUTPUT_FILE:
          process.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE ?? join(workspaceRoot, ".cache", "last-run.json"),
      },
    });
    if (result.exitCode !== 0) throw new Error(`Playwright exited with code ${result.exitCode}`);
  });
}

async function cleanupProject(args: string[]) {
  const [flag, project, ...extra] = args[0] === "--" ? args.slice(1) : args;
  if (flag !== "--project" || !project || extra.length > 0) {
    throw new Error("cleanup requires --project <exact-project>");
  }
  const { cleanupE2EProject } = await import("./e2e-runtime.ts");
  await cleanupE2EProject(repositoryRoot, project);
  console.log(JSON.stringify({ status: "exact-project-cleaned", project }));
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === "e2e" && args.join(" ") !== "--managed" && args.join(" ") !== "-- --managed") {
      await runContainerPlaywright(args);
    } else if ((command === "managed" && args.length === 0) || command === "e2e") {
      const { signal, dispose } = captureE2EInterruptions();
      try {
        await runManagedAcceptance(signal);
      } finally {
        dispose();
      }
    } else if (command === "cleanup") {
      await cleanupProject(args);
    } else if (command === "build-images") {
      if (args.length > 0) throw new Error("build-images does not accept arguments");
      const { buildE2EImages } = await import("./e2e-runtime.ts");
      await buildE2EImages({ repositoryRoot });
    } else {
      throw new Error("expected command: e2e | managed | cleanup | build-images");
    }
  } catch (error) {
    console.error(formatResourceFailure(error));
    process.exitCode = 1;
  }
}
