import type { SourceTx, SourceUnitOfWork, UnitOfWorkTransactionOptions } from "@backend/platform/unit-of-work";

export class ClientMutationTargetRequiredError extends Error {
  constructor(message = "Client mutation must bind exactly one target") {
    super(message);
    this.name = "ClientMutationTargetRequiredError";
  }
}

type RegisterGenericCacheInvalidation = (invalidate: () => Promise<unknown>) => void;
export type BindAdminClientMutationTarget = <T>(
  clientCode: string,
  mutation: (registerGenericCacheInvalidation: RegisterGenericCacheInvalidation) => Promise<T>,
) => Promise<T>;

export interface CreateAdminClientMutationOptions {
  readonly invalidateRuntimeSnapshot: (clientCode: string) => Promise<unknown>;
  readonly uow: SourceUnitOfWork;
}

export function createAdminClientMutation(options: CreateAdminClientMutationOptions) {
  async function transaction<T>(
    callback: (tx: SourceTx, bindTarget: BindAdminClientMutationTarget) => Promise<T>,
    transactionOptions?: UnitOfWorkTransactionOptions,
  ): Promise<T> {
    return options.uow.transaction(async (tx) => {
      let targetBound = false;
      const bindTarget: BindAdminClientMutationTarget = async (clientCode, mutation) => {
        if (targetBound) throw new ClientMutationTargetRequiredError();
        targetBound = true;
        tx.afterCommit.bestEffort("admin.client.runtime_snapshot.invalidate", async () => {
          await options.invalidateRuntimeSnapshot(clientCode);
        });
        return mutation((invalidate) => {
          tx.afterCommit.bestEffort("admin.client.cache.invalidate", async () => {
            await invalidate();
          });
        });
      };

      const result = await callback(tx, bindTarget);
      if (!targetBound) throw new ClientMutationTargetRequiredError();
      return result;
    }, transactionOptions);
  }

  return { transaction };
}
