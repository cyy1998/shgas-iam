import { registerRebuilds } from "@backend/documents/core/update";
import {
  type UserDocumentSource,
  type UserDocumentSourceChange,
  UserDocumentSourceSchema,
  userDocumentSourceReason,
} from "@backend/documents/core/user/producer";
import type { SourceTx } from "@backend/platform/db";
import { documentQueues } from "../../options";
import { type DocumentQueue, enqueueDocuments, enqueueRebuilds } from "../../queue";

export function createUserDocumentRecorder({ boss, clock }: { boss: DocumentQueue; clock: { nowDate(): Date } }) {
  return async ({ db, observability }: SourceTx, changes: readonly UserDocumentSourceChange[]) => {
    const direct = new Map<number, UserDocumentSource>();
    const expand: UserDocumentSource[] = [];
    for (const change of changes) {
      const source = UserDocumentSourceSchema.parse({
        change,
        reason: userDocumentSourceReason(change.kind),
        requestId: observability?.requestId ?? undefined,
        traceId: observability?.traceId ?? undefined,
      });
      if ("userId" in source.change) direct.set(source.change.userId, source);
      else expand.push(source);
    }
    await enqueueDocuments(boss, db, documentQueues.user.expand, expand);
    if (!direct.size) return;
    const requests = await registerRebuilds(db, "user", [...direct.keys()], clock.nowDate());
    await enqueueRebuilds(
      boss,
      db,
      "user",
      requests.map((request) => {
        const { reason, requestId, traceId } = direct.get(request.targetId)!;
        return { ...request, reason, requestId, traceId };
      }),
    );
  };
}
