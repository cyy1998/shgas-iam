import type { AdminAuditContext } from "@backend/platform/runtime/audit";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import type { TransactionContext, UnitOfWorkPort, UnitOfWorkTransactionOptions } from "@backend/platform/unit-of-work";
import type { AdminMutationResult } from "@iam/contracts-directory";

export function adminAuditTransactionOptions(auditContext?: AdminAuditContext): UnitOfWorkTransactionOptions {
  return {
    observability: pickObservabilityContext(auditContext),
  };
}

/** One UoW owns locking and commit; domains retain all comparisons and side-effect decisions. */
export function createAdminMutation<Ports extends object>(uow: UnitOfWorkPort<Ports>) {
  function transaction<Result>(
    command: (tx: TransactionContext<Ports>) => Promise<AdminMutationResult<Result>>,
    options?: UnitOfWorkTransactionOptions,
  ): Promise<AdminMutationResult<Result>> {
    return uow.transaction(command, options);
  }

  return {
    transaction,
    async locked<Target, Result>(
      lock: (tx: TransactionContext<Ports>) => Promise<Target | null>,
      notFound: () => Error,
      command: (tx: TransactionContext<Ports>, target: Target) => Promise<AdminMutationResult<Result>>,
      options?: UnitOfWorkTransactionOptions,
    ) {
      return transaction(async (tx) => {
        const target = await lock(tx);
        if (target === null) throw notFound();
        return command(tx, target);
      }, options);
    },
  };
}
