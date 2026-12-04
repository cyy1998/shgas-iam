import type { Database } from "@backend/platform/db";
import type { createSourceUnitOfWork, SourceUnitOfWork } from "@backend/platform/unit-of-work";
import type { createAdminSourceCommandDependencies } from "@backend/surfaces/admin/bootstrap";

type AssertTrue<T extends true> = T;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Options = Parameters<typeof createAdminSourceCommandDependencies>[0];

export type CompositionDatabaseOwnsTransaction = AssertTrue<Equal<Options["db"], Database>>;
export type SourceFactoryRequiresDatabase = AssertTrue<Equal<Parameters<typeof createSourceUnitOfWork>[0], Database>>;
export type CompositionUsesSourceUnitOfWork = AssertTrue<
  Equal<ReturnType<typeof createAdminSourceCommandDependencies>["uow"], SourceUnitOfWork>
>;
