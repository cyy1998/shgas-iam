import { createSessionMaintenance } from "@backend/identity/session-management/maintenance";
import { runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import type { CommandContext } from "@backend/surfaces/ops/command-context";
import { parsePostgresMaintenanceEnv } from "@backend/surfaces/ops/env";
import { parseSessionClearArgs } from "./arguments";

export async function run(args: string[], context: CommandContext = process) {
  let input: ReturnType<typeof parseSessionClearArgs>;
  try {
    input = parseSessionClearArgs(args);
  } catch {
    context.stdout.write(`${JSON.stringify({ version: 1, status: "failed", reason: "invalid-input" })}\n`);
    context.exitCode = 2;
    return;
  }
  const { mode, deadlineMs } = input;
  const report = {
    version: 1,
    mode,
    status: "failed",
    reason: "operation-failed",
    tables: {} as Record<string, number>,
  };
  try {
    const { databaseUrl } = parsePostgresMaintenanceEnv(context.env, context.stderr);
    const resources = createSessionMaintenance(databaseUrl, deadlineMs);
    report.tables = await runMaintenanceCommandWithLifecycle({
      signals: context,
      deadlineMs,
      shutdown: resources.close,
      run: async (signal) => {
        signal.throwIfAborted();
        return resources.run(mode);
      },
    });
    if (mode === "verify" && Object.values(report.tables).some((count) => count > 0)) report.reason = "sessions-remain";
    else {
      report.status = "completed";
      report.reason = "scope-complete";
    }
  } catch {
    report.status = "failed";
  }
  context.stdout.write(`${JSON.stringify(report)}\n`);
  if (report.status === "completed") context.exitCode = 0;
  else context.exitCode ||= 1;
}
