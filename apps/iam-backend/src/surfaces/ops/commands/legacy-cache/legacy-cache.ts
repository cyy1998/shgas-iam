import {
  createLegacyCacheMaintenance,
  type LegacyCacheOwner,
  type RedisPrefixMaintenanceReport,
} from "@backend/platform/runtime/maintenance";
import type { CommandContext } from "@backend/surfaces/ops/command-context";
import { runOfflineRedisCommand } from "@backend/surfaces/ops/offline-redis-command";
import { parseLegacyCacheArgs } from "./arguments";

type OwnerReport = Partial<RedisPrefixMaintenanceReport> & {
  owner: LegacyCacheOwner;
  status: "completed" | "failed";
};

export async function run(args: string[], context: CommandContext = process) {
  let input: ReturnType<typeof parseLegacyCacheArgs>;
  try {
    input = parseLegacyCacheArgs(args);
  } catch {
    context.stdout.write(`${JSON.stringify({ version: 1, status: "failed", reason: "invalid-input" })}\n`);
    context.exitCode = 2;
    return;
  }

  const owners: OwnerReport[] = [];
  let completed = false;
  try {
    await runOfflineRedisCommand({
      signals: context,
      deadlineMs: input.deadlineMs,
      environment: context.env,
      stderr: context.stderr,
      run: async (redis, signal) => {
        for (const owner of createLegacyCacheMaintenance(redis, input, signal)) {
          signal.throwIfAborted();
          try {
            const result = await owner.run();
            signal.throwIfAborted();
            const status =
              result.unknown === 0 && (input.mode !== "verify" || result.matching === 0) ? "completed" : "failed";
            owners.push({ owner: owner.name, status, ...result });
          } catch {
            owners.push({ owner: owner.name, status: "failed" });
          }
        }
      },
    });
    completed = owners.length > 0 && owners.every((owner) => owner.status === "completed");
  } catch {
    completed = false;
  }

  const report = {
    version: 1,
    mode: input.mode,
    status: completed ? "completed" : "failed",
    reason: completed ? "scope-complete" : "operation-failed",
    preservation: "requires_independent_baseline_comparison",
    owners,
  };
  context.stdout.write(`${JSON.stringify(report)}\n`);
  context.exitCode = completed ? 0 : 1;
}
