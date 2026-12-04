import { relations } from "@backend/platform/db/relations";
import type { SourceUnitOfWork } from "@backend/platform/unit-of-work";
import { createImmediateUnitOfWork } from "@backend/platform/unit-of-work/testing";
import { drizzle } from "drizzle-orm/postgres-js";

export function createSourceCommandTestUnitOfWork(): SourceUnitOfWork {
  const db = Object.assign(drizzle.mock({ relations }), {
    rollback(): never {
      return unexpectedTestCall();
    },
    async setTransaction() {
      unexpectedTestCall();
    },
  });
  return createImmediateUnitOfWork({ db, observability: null });
}

export function unexpectedTestCall(): never {
  throw new Error("Unexpected call to a test dependency");
}
