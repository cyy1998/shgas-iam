import type { Database } from "@backend/platform/db";
import {
  type AfterCommitLoggerPort,
  createSourceUnitOfWork,
  type SourceUnitOfWork,
  type SqlSession,
} from "@backend/platform/unit-of-work";

export function assertSourceUnitOfWorkContract(
  db: Database,
  logger: AfterCommitLoggerPort,
  prepare: (session: SqlSession) => Promise<void>,
) {
  const uow: SourceUnitOfWork = createSourceUnitOfWork(db, logger, prepare);
  return uow.transaction(async ({ db: session }) => {
    // @ts-expect-error A SQL participant cannot start a transaction.
    await session.transaction(async () => {});
  });
}
