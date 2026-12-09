import type { UserDocumentSourceChange } from "@iam/backend/documents/core/user/producer";
import { UserDocumentJobName } from "@iam/backend/documents/core/user/worker";
import type { BullMqRedisConfig } from "@iam/backend/documents/jobs";
import { createUserDocumentWriteResources } from "@iam/backend/documents/jobs/documents/user";
import type { DbClient } from "@iam/backend/platform/db";
import { userDocumentOutboxEntries } from "@iam/backend/platform/db/schema/public";
import { and, eq, sql } from "drizzle-orm";

export function createUserDocumentWakeFault(options: { db: DbClient; redis: BullMqRedisConfig }) {
  const { queue, close } = createUserDocumentWriteResources({ redis: options.redis, logger: console });
  return {
    close,
    // The caller must stop the Worker in its dedicated test project before injecting the fault.
    async dropWaitingAttributeDefinitionWake(attributeCode: string, signal: AbortSignal) {
      const change = {
        kind: "custom-attribute-definition",
        entityType: "user",
        attributeCode,
      } satisfies UserDocumentSourceChange;
      signal.throwIfAborted();
      const pending = await options.db
        .select({ id: userDocumentOutboxEntries.id })
        .from(userDocumentOutboxEntries)
        .where(
          and(
            eq(userDocumentOutboxEntries.status, "pending"),
            sql`${userDocumentOutboxEntries.source} @> ${JSON.stringify({ change })}::text::jsonb`,
          ),
        )
        .limit(2);
      const [entry] = pending;
      if (!entry || pending.length !== 1)
        throw new Error("Expected exactly one pending User Document outbox entry for the definition");

      signal.throwIfAborted();
      await queue.waitUntilReady();
      const jobs = await queue.getJobs(["waiting"]);
      const wakes = jobs.filter(
        (job) =>
          job.name === UserDocumentJobName.ExpandUserDocumentOutbox &&
          "outboxId" in job.data &&
          job.data.outboxId === entry.id,
      );
      const [wake] = wakes;
      if (!wake || wakes.length !== 1) throw new Error("Expected exactly one waiting job for the pending outbox entry");
      signal.throwIfAborted();
      await wake.remove();
    },
  };
}
