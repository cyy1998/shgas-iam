import process from "node:process";
import type { CommandContext } from "@backend/surfaces/ops/command-context";
import { parseAuditActionMaintenanceCommandEnv } from "@backend/surfaces/ops/env";

export function parseAuditActionMaintenanceArgs(args: readonly string[]): AuditActionMaintenanceMode | undefined {
  const [mode, ...flags] = args.filter((arg) => arg !== "--");
  if (
    ((mode === "inventory" || mode === "verify") && flags.length === 0) ||
    (mode === "apply" && flags.length === 1 && flags[0] === "--writers-stopped")
  )
    return mode;
  return undefined;
}

type AuditActionMaintenanceMode = "inventory" | "apply" | "verify";
type RunMaintenance = (databaseUrl: string, mode: AuditActionMaintenanceMode) => Promise<{ status: string }>;

async function main(args: string[], runMaintenance: RunMaintenance, context: CommandContext) {
  const mode = parseAuditActionMaintenanceArgs(args);
  if (!mode) {
    context.stdout.write(`${JSON.stringify({ version: 1, status: "failed", reason: "invalid-arguments" })}\n`);
    context.exitCode = 2;
    return;
  }
  const { databaseUrl } = parseAuditActionMaintenanceCommandEnv(context.env, context.stderr);
  const report = await runMaintenance(databaseUrl, mode);
  context.stdout.write(`${JSON.stringify(report)}\n`);
  if (report.status === "failed") context.exitCode = 1;
}

export async function run(args: string[], runMaintenance: RunMaintenance, context: CommandContext = process) {
  try {
    await main(args, runMaintenance, context);
  } catch {
    context.exitCode = 1;
    context.stdout.write(`${JSON.stringify({ version: 1, status: "failed", reason: "operation-failed" })}\n`);
  }
}
