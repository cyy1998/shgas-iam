import {
  createOfflineMaintenanceRedis,
  runMaintenanceCommandWithLifecycle,
} from "@backend/platform/runtime/maintenance";
import type { CommandContext } from "./command-context";
import { parseOfflineMaintenanceEnv } from "./env";

type OfflineRedisConnection = ReturnType<typeof createOfflineMaintenanceRedis>;

export async function runOfflineRedisCommand(input: {
  environment: NodeJS.ProcessEnv;
  stderr?: CommandContext["stderr"];
  signals?: Parameters<typeof runMaintenanceCommandWithLifecycle>[0]["signals"];
  deadlineMs: number;
  run: (redis: OfflineRedisConnection["redis"], signal: AbortSignal) => Promise<void>;
}) {
  let connection: OfflineRedisConnection | undefined;
  return await runMaintenanceCommandWithLifecycle({
    signals: input.signals,
    deadlineMs: input.deadlineMs,
    async shutdown() {
      connection?.close();
    },
    async run(signal) {
      connection = createOfflineMaintenanceRedis(parseOfflineMaintenanceEnv(input.environment, input.stderr), signal);
      await connection.connect();
      return await input.run(connection.redis, signal);
    },
  });
}
