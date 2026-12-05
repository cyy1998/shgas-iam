import {
  type CreateOrganizationDocumentInvalidationInput,
  createOrganizationDocumentInvalidation,
  type OrganizationDocumentSourceChange,
} from "@backend/documents/core/organization/producer";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { createOrganizationDocumentQueueResources } from "./queue-resources";

export type OrganizationDocumentJobProducer = ReturnType<
  typeof createOrganizationDocumentQueueResources
>["jobProducer"];

export function createOrganizationDocumentRecorder(options: {
  jobProducer: Pick<OrganizationDocumentJobProducer, "enqueueOutboxEntries">;
  clock?: CreateOrganizationDocumentInvalidationInput["clock"];
}) {
  return (tx: SourceTx, changes: readonly OrganizationDocumentSourceChange[]) =>
    createOrganizationDocumentInvalidation({
      db: tx.db,
      jobProducer: options.jobProducer,
      lifecycle: tx,
      clock: options.clock,
    }).recordChanges(changes);
}

export function createOrganizationDocumentWriteResources(
  options: Parameters<typeof createOrganizationDocumentQueueResources>[0] & {
    clock?: CreateOrganizationDocumentInvalidationInput["clock"];
  },
) {
  const resources = createOrganizationDocumentQueueResources(options);
  return {
    ...resources,
    recordChanges: createOrganizationDocumentRecorder({ jobProducer: resources.jobProducer, clock: options.clock }),
  };
}
