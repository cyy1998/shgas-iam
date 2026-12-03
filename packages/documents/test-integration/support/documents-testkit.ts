import type { DbClient } from "@iam/db";
import { UserDocumentWorkStatus, userDocumentRebuildStates } from "@iam/db/schema";
import { seedUser } from "@iam/db/testing/seed";
import { publishUserDocument } from "@iam/documents/testing";
import type { OrganizationOutboxJobPayload, OrganizationRebuildJobPayload } from "../../src/organization/producer";
import {
  type CreateOrganizationDocumentProcessorInput,
  createOrganizationDocumentProcessor,
} from "../../src/organization/worker";

export async function seedPublishedUser(db: DbClient, values: Parameters<typeof seedUser>[1], observedAt: Date) {
  const user = await seedUser(db, values);
  await publishReadyUser(db, user.id, observedAt);
  return user;
}

export async function publishReadyUser(db: DbClient, userId: number, observedAt: Date) {
  await publishUserDocument(db, userId);
  await db.insert(userDocumentRebuildStates).values({
    userId,
    status: UserDocumentWorkStatus.Processed,
    processedAt: observedAt,
    postPublicationVersion: "1",
    postPublicationStatus: "processed",
    postPublicationCompletedAt: observedAt,
  });
}

export function createOrganizationDocumentTestRuntime(
  db: CreateOrganizationDocumentProcessorInput["db"],
  lockTimeoutMs?: number,
) {
  const sourceJobs: OrganizationOutboxJobPayload[] = [];
  const rebuildJobs: OrganizationRebuildJobPayload[] = [];
  const processor = createOrganizationDocumentProcessor({
    db,
    lockTimeoutMs,
    jobProducer: {
      async enqueueOutboxEntries(payloads) {
        sourceJobs.push(...payloads);
        return { enqueued: payloads.length };
      },
      async enqueueRebuilds(payloads) {
        rebuildJobs.push(...payloads);
        return { enqueued: payloads.length };
      },
    },
  });

  async function drain() {
    for (const payload of sourceJobs.splice(0)) await processor.processOutbox(payload);
    for (const payload of rebuildJobs.splice(0)) await processor.processRebuild(payload);
  }
  return { processor, sourceJobs, rebuildJobs, drain };
}
