import { parseArgs } from "node:util";
import {
  createClientSnapshotMaintenance,
  createClientSnapshotVerifier,
} from "@backend/identity/client-snapshot/maintenance";
import type { CommandContext } from "@backend/surfaces/ops/command-context";
import { runOfflineRedisCommand } from "@backend/surfaces/ops/offline-redis-command";
import { ClientCodeSchema } from "@iam/contracts-core";
import { z } from "zod";
import { hasRepeatedLongOptions } from "../arguments";
import { parseCommandDeadline } from "../deadline-option";

export function parseClientSnapshotMaintenanceArgs(argv: string[]) {
  const mode = z.enum(["repair", "verify"]).parse(argv[0]);
  const args = argv[1] === "--" ? argv.slice(2) : argv.slice(1);
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      all: { type: "boolean" },
      "client-code": { type: "string" },
      "writers-stopped": { type: "boolean" },
      drained: { type: "boolean" },
      "deadline-ms": { type: "string" },
    },
  });
  if (hasRepeatedLongOptions(args)) throw new Error("Repeated maintenance input");
  const clientCode = values["client-code"] === undefined ? undefined : ClientCodeSchema.parse(values["client-code"]);
  if (
    clientCode
      ? mode !== "repair" || values.all || values["writers-stopped"] || values.drained
      : !values.all || !values["writers-stopped"] || !values.drained
  ) {
    throw new Error("Explicit maintenance scope required");
  }
  const deadlineMs = parseCommandDeadline(values["deadline-ms"], clientCode ? 10_000 : 300_000);
  return { mode, clientCode, deadlineMs };
}

export async function runClientSnapshotMaintenance(
  args: string[],
  environment: NodeJS.ProcessEnv,
  signals?: Parameters<typeof runOfflineRedisCommand>[0]["signals"],
) {
  let input: ReturnType<typeof parseClientSnapshotMaintenanceArgs>;
  try {
    input = parseClientSnapshotMaintenanceArgs(args);
  } catch {
    return { report: { version: 1, status: "failed", reason: "invalid-input" }, exitCode: 2 };
  }
  const report: {
    version: number;
    owner: string;
    mode: string;
    status: string;
    reason: string;
    scope: "client-protocol-snapshot" | "all-client-runtime-caches";
    matching?: number;
    clientCode?: string;
  } = {
    version: 1,
    owner: "client-snapshot-v1",
    mode: input.mode,
    status: "failed",
    reason: "operation-failed",
    scope: input.clientCode ? "client-protocol-snapshot" : "all-client-runtime-caches",
    ...(input.clientCode ? { clientCode: input.clientCode } : {}),
  };
  try {
    await runOfflineRedisCommand({
      signals,
      deadlineMs: input.deadlineMs,
      environment,
      run: async (redis, signal) => {
        if (input.mode === "verify") {
          const verifier = createClientSnapshotVerifier({
            scan: async (cursor, match, pattern, count, limit) =>
              await redis.scan(cursor, match, pattern, count, limit),
          });
          const result = await verifier.verifyAllAfterRedisRestore({ protocolTrafficStopped: true });
          report.matching = result.matchingKeys;
          if (result.matchingKeys !== 0) throw new Error("Snapshot state remains");
        } else {
          const owner = createClientSnapshotMaintenance(redis);
          if (input.clientCode) await owner.repairClient(input.clientCode);
          else await owner.repairAllAfterRedisRestore({ protocolTrafficStopped: true });
        }
        signal.throwIfAborted();
        report.status = "completed";
        report.reason = "scope-complete";
      },
    });
  } catch {
    report.status = "failed";
    report.reason = "operation-failed";
  }
  return { report, exitCode: report.status === "completed" ? 0 : 1 };
}

export async function run(args: string[], context: CommandContext = process) {
  const { report, exitCode } = await runClientSnapshotMaintenance(args, context.env, context);
  context.stdout.write(`${JSON.stringify(report)}\n`);
  context.exitCode = exitCode;
}
