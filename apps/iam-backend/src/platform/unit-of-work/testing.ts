import type { AfterCommitLoggerPort } from "./after-commit";
import { createUnitOfWork, type UnitOfWorkPort } from "./unit-of-work";

const noopAfterCommitLogger: AfterCommitLoggerPort = {
  warn: () => undefined,
  error: () => undefined,
};

export interface CreateImmediateUnitOfWorkOptions {
  logger?: AfterCommitLoggerPort;
}

export function createImmediateUnitOfWork<TxPorts extends object>(
  txPorts: TxPorts,
  options: CreateImmediateUnitOfWorkOptions = {},
): UnitOfWorkPort<TxPorts> {
  return createUnitOfWork<TxPorts, TxPorts>({
    db: { transaction: (callback) => callback(txPorts) },
    logger: options.logger ?? noopAfterCommitLogger,
    createTxPorts: (ports) => ports,
  });
}
