import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import type { SourceTx, SourceUnitOfWork } from "@backend/platform/db";

export interface AdminSourceCommandDeps {
  clock: { nowDate: () => Date };
  uow: SourceUnitOfWork;
  recordUserDocumentChanges: (tx: SourceTx, changes: readonly UserDocumentSourceChange[]) => Promise<void>;
}
