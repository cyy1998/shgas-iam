import type { createUserDocumentUpdateProcessor } from "../worker/user-document-update.processor";

export interface UserDocumentRepairDependencies {
  maintenance: Pick<ReturnType<typeof createUserDocumentUpdateProcessor>, "repairFailedOrStale">;
  clock: { nowDate: () => Date };
  logger: { info: (data: Record<string, unknown>, message: string) => void };
  config: { limit: number; repairStaleSeconds: number };
}

export interface UserDocumentRepairOptions {
  staleBefore?: Date;
  limit?: number;
  signal?: AbortSignal;
}

export async function repairUserDocument(
  deps: UserDocumentRepairDependencies,
  options: UserDocumentRepairOptions = {},
) {
  options.signal?.throwIfAborted();
  const staleBefore =
    options.staleBefore ?? new Date(deps.clock.nowDate().getTime() - deps.config.repairStaleSeconds * 1000);
  const limit = options.limit ?? deps.config.limit;
  const result = await deps.maintenance.repairFailedOrStale({ staleBefore, limit, signal: options.signal });
  options.signal?.throwIfAborted();
  deps.logger.info(
    { ...result, publication: "not-verified", staleBefore: staleBefore.toISOString(), limit },
    "User Document repair wakeups finished; wait for publication and run verification",
  );
  if (result.failed > 0) throw new Error("User Document repair remains incomplete");
  return result;
}
