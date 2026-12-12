import { AsyncLocalStorage } from "node:async_hooks";
import { INTERNAL_QUERY_POOL_MAX } from "../../database-pool-limits";

export const INTERNAL_HANDLER_TIMEOUT_MS = 5_000;

const activeQueryBudgetGuard = new AsyncLocalStorage<() => void>();
export const getActiveQueryBudgetGuard = () => activeQueryBudgetGuard.getStore();

export function createInternalHandlerBudget(budgetMs = INTERNAL_HANDLER_TIMEOUT_MS) {
  let active = 0;
  const waiting = new Set<() => void>();

  function dispatch() {
    for (const execute of waiting) {
      if (active >= INTERNAL_QUERY_POOL_MAX) break;
      waiting.delete(execute);
      active++;
      queueMicrotask(execute);
    }
  }

  // Create one budget per dedicated read pool. Only admitted requests reach the driver.
  return function run<T>(
    operation: (startQuery: () => void) => Promise<T>,
    createTimeoutError: (stage: "queue" | "query") => Error,
  ): Promise<T> {
    const deadline = performance.now() + budgetMs;
    return new Promise<T>((resolve, reject) => {
      let expired = false;
      let started = false;
      const timeout = setTimeout(expire, budgetMs);

      function expire() {
        if (expired) return;
        expired = true;
        waiting.delete(execute);
        reject(createTimeoutError(started ? "query" : "queue"));
      }

      function startQuery() {
        if (expired || performance.now() >= deadline) {
          expire();
          throw createTimeoutError("queue");
        }
        started = true;
      }

      async function execute() {
        try {
          // A slot can open up before the overdue timer has run.
          if (expired || performance.now() >= deadline) {
            expire();
            return;
          }
          const result = await activeQueryBudgetGuard.run(startQuery, () => operation(startQuery));
          if (performance.now() >= deadline) expire();
          else resolve(result);
        } catch (error) {
          if (performance.now() >= deadline) expire();
          else reject(error);
        } finally {
          clearTimeout(timeout);
          // Keep the slot until the underlying query settles, even after an HTTP timeout.
          active--;
          dispatch();
        }
      }

      waiting.add(execute);
      dispatch();
    });
  };
}
