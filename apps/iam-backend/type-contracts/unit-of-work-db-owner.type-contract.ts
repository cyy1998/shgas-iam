import type { createDocumentSource } from "@backend/documents/jobs";
import type { createSourceUnitOfWork, Database, SourceUnitOfWork } from "@backend/platform/db";
import type { createAdminSourceCommandDependencies } from "@backend/surfaces/admin/bootstrap";

type AssertTrue<T extends true> = T;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Options = Parameters<typeof createAdminSourceCommandDependencies>[0];

export type CompositionDatabaseOwnsTransaction = AssertTrue<
  Equal<Parameters<typeof createDocumentSource>[0], Database>
>;
export type AdminUsesDocumentSource = AssertTrue<Equal<Options["uow"], ReturnType<typeof createDocumentSource>["uow"]>>;
export type SourceFactoryRequiresDatabase = AssertTrue<Equal<Parameters<typeof createSourceUnitOfWork>[0], Database>>;
export type CompositionUsesSourceUnitOfWork = AssertTrue<
  Equal<ReturnType<typeof createAdminSourceCommandDependencies>["uow"], SourceUnitOfWork>
>;
