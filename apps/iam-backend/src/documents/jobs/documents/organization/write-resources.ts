import {
  type CreateOrganizationDocumentInvalidationInput,
  createOrganizationDocumentInvalidation,
} from "@backend/documents/core/organization/producer";
import {
  ORGANIZATION_DOCUMENT_QUEUE_NAME,
  ORGANIZATION_OUTBOX_JOB_NAME,
  ORGANIZATION_REBUILD_JOB_NAME,
  type OrganizationDocumentJobProducerPort,
  type OrganizationOutboxJobPayload,
  OrganizationOutboxJobPayloadSchema,
  type OrganizationRebuildJobPayload,
  OrganizationRebuildJobPayloadSchema,
} from "@backend/documents/core/organization/work.types";
import { createJobWakeUpProducer, type JobWakeUpQueuePort } from "../../index";
import {
  createDocumentRecorder,
  createDocumentWriteResources,
  type DocumentWriteResourcesOptions,
} from "../document-write-resources";

export type OrganizationDocumentJobName = typeof ORGANIZATION_OUTBOX_JOB_NAME | typeof ORGANIZATION_REBUILD_JOB_NAME;
export type OrganizationDocumentJobPayload = OrganizationOutboxJobPayload | OrganizationRebuildJobPayload;
export type OrganizationDocumentQueueProducerPort = JobWakeUpQueuePort<
  OrganizationDocumentJobPayload,
  OrganizationDocumentJobName
>;

export function createOrganizationDocumentJobProducer(
  queue: OrganizationDocumentQueueProducerPort,
  options: { wakeUpTimeoutMs?: number } = {},
): OrganizationDocumentJobProducerPort {
  const transport = createJobWakeUpProducer(queue, {
    label: "Organization Document",
    timeoutErrorName: "OrganizationDocumentWakeUpTimeoutError",
    wakeUpTimeoutMs: options.wakeUpTimeoutMs,
  });
  return {
    async enqueueOutboxEntries(payloads) {
      const result = await transport.enqueue(
        ORGANIZATION_OUTBOX_JOB_NAME,
        payloads.map((payload) => OrganizationOutboxJobPayloadSchema.parse(payload)),
      );
      return { enqueued: result.enqueued };
    },
    async enqueueRebuilds(payloads) {
      const result = await transport.enqueue(
        ORGANIZATION_REBUILD_JOB_NAME,
        payloads.map((payload) => OrganizationRebuildJobPayloadSchema.parse(payload)),
      );
      return { enqueued: result.enqueued };
    },
  };
}

export type OrganizationDocumentJobProducer = ReturnType<typeof createOrganizationDocumentJobProducer>;

export function createOrganizationDocumentRecorder(
  options: Pick<CreateOrganizationDocumentInvalidationInput, "jobProducer" | "clock">,
) {
  return createDocumentRecorder(options, createOrganizationDocumentInvalidation);
}

export function createOrganizationDocumentWriteResources(options: DocumentWriteResourcesOptions) {
  return createDocumentWriteResources(options, {
    name: ORGANIZATION_DOCUMENT_QUEUE_NAME,
    errorMessage: "organization document write queue error",
    createJobProducer: (queue: OrganizationDocumentQueueProducerPort, wakeUpTimeoutMs) =>
      createOrganizationDocumentJobProducer(queue, { wakeUpTimeoutMs }),
    createInvalidation: createOrganizationDocumentInvalidation,
  });
}
