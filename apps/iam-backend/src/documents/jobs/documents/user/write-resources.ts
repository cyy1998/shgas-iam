import {
  type CreateUserDocumentInvalidationDeps,
  createUserDocumentInvalidation,
  type UserDocumentSourceChange,
} from "@backend/documents/core/user/producer";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { createUserDocumentQueueResources } from "./queue-resources";

export type { UserDocumentJobProducer } from "./job-producer";

export function createUserDocumentRecorder(options: Pick<CreateUserDocumentInvalidationDeps, "jobProducer" | "clock">) {
  return (tx: SourceTx, changes: readonly UserDocumentSourceChange[]) =>
    createUserDocumentInvalidation({
      db: tx.db,
      jobProducer: options.jobProducer,
      lifecycle: tx,
      clock: options.clock,
    }).recordChanges(changes);
}

export function createUserDocumentWriteResources(
  options: Parameters<typeof createUserDocumentQueueResources>[0] & {
    clock?: CreateUserDocumentInvalidationDeps["clock"];
  },
) {
  const resources = createUserDocumentQueueResources(options);
  return {
    ...resources,
    recordChanges: createUserDocumentRecorder({
      jobProducer: resources.jobProducer,
      clock: options.clock ?? { nowDate: () => new Date() },
    }),
  };
}
