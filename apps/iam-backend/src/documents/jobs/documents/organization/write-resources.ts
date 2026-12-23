import {
  type OrganizationDocumentSourceChange,
  organizationDocumentSources,
} from "@backend/documents/core/organization/producer";
import { DocumentTraceSchema } from "@backend/documents/core/trace";
import { registerRebuilds } from "@backend/documents/core/update";
import type { SourceTx } from "@backend/platform/db";
import { documentQueues } from "../../options";
import { type DocumentQueue, enqueueDocuments, enqueueRebuilds } from "../../queue";

export function createOrganizationDocumentRecorder({
  boss,
  clock,
}: {
  boss: DocumentQueue;
  clock: { nowDate(): Date };
}) {
  return async ({ db, observability }: SourceTx, changes: readonly OrganizationDocumentSourceChange[]) => {
    const trace = DocumentTraceSchema.parse({
      requestId: observability?.requestId ?? undefined,
      traceId: observability?.traceId ?? undefined,
    });
    const direct: number[] = [];
    const expand = [];
    for (const source of organizationDocumentSources(changes)) {
      if ("organizationId" in source && source.scope === "self") direct.push(source.organizationId);
      else expand.push({ ...source, ...trace });
    }
    await enqueueDocuments(boss, db, documentQueues.organization.expand, expand);
    if (!direct.length) return;
    const requests = await registerRebuilds(db, "organization", direct, clock.nowDate());
    await enqueueRebuilds(
      boss,
      db,
      "organization",
      requests.map((request) => ({ ...request, ...trace })),
    );
  };
}
