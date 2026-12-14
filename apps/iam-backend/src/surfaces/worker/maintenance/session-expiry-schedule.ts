import type { WorkerLogger } from "../runtime.types";

export function startSessionExpirySchedule(options: {
  logger: Pick<WorkerLogger, "info" | "error">;
  cleanup: (signal: AbortSignal) => Promise<{ deleted: Record<string, number>; hasMore: boolean }>;
  intervalMs?: number;
}) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function run() {
    try {
      const result = await options.cleanup(controller.signal);
      options.logger.info(
        { event: "session.expiry.completed", ...result },
        "expired session storage cleanup completed",
      );
    } catch (error) {
      options.logger.error(
        { event: "session.expiry.failed", errorType: error instanceof Error ? error.name : "UnknownError" },
        "expired session storage cleanup failed",
      );
    } finally {
      if (!controller.signal.aborted)
        timer = setTimeout(
          () => {
            active = run();
          },
          options.intervalMs ?? 5 * 60 * 1000,
        );
    }
  }
  let active = run();
  return {
    async close() {
      controller.abort();
      clearTimeout(timer);
      await active;
    },
  };
}
