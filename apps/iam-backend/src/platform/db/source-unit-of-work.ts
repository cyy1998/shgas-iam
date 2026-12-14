import type { ObservabilityContext } from "@backend/platform/runtime/observability";
import {
  type AfterCommitLoggerPort,
  createUnitOfWork,
  type TransactionContext,
  type UnitOfWorkPort,
} from "@backend/platform/unit-of-work";
import type { Database, DbTransaction } from "./database";

export type SqlSession = Omit<DbTransaction, "transaction">;
export type SourcePorts = { readonly db: SqlSession; readonly observability: ObservabilityContext | null };
export type SourceUnitOfWork = UnitOfWorkPort<SourcePorts>;
export type SourceTx = TransactionContext<SourcePorts>;

export function createSourceUnitOfWork(
  db: Database,
  logger: AfterCommitLoggerPort,
  prepare?: (db: SqlSession) => Promise<void>,
): SourceUnitOfWork {
  return createUnitOfWork({
    db,
    logger,
    prepare,
    createTxPorts: (tx, lifecycle) => ({ db: tx, observability: lifecycle.observability }),
  });
}
