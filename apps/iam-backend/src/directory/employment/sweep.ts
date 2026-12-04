import type { Database } from "@backend/platform/db";
import { createSourceUnitOfWork } from "@backend/platform/unit-of-work";
import { createSweep, prepareSweepTransaction } from "./internal/sweep";

type EmploymentSweepOptions = Omit<Parameters<typeof createSweep>[0], "uow"> & {
  db: Database;
  logger: Parameters<typeof createSourceUnitOfWork>[1];
};

export function createEmploymentSweep({ db, ...options }: EmploymentSweepOptions) {
  return createSweep({ ...options, uow: createSourceUnitOfWork(db, options.logger, prepareSweepTransaction) });
}
