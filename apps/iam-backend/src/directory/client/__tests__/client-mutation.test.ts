import { describe, expect, mock, test } from "bun:test";
import { createSourceCommandTestUnitOfWork } from "@backend/directory/admin/__tests__/source-command-fixture";
import { captureRejection } from "@iam/test-support/assertions";
import { ClientMutationTargetRequiredError, createAdminClientMutation } from "../internal/client-mutation";

function createLogger() {
  return {
    error: mock((_fields: Record<string, unknown>, _message: string) => undefined),
  };
}

describe("Admin Client target-bound mutation", () => {
  test("rejects a successful transaction callback that never binds a Client target", async () => {
    const invalidateClient = mock(async () => undefined);
    const mutation = createAdminClientMutation({
      invalidateRuntimeSnapshot: invalidateClient,
      logger: createLogger(),
      uow: createSourceCommandTestUnitOfWork(),
    });
    const rejected = await captureRejection(mutation.transaction(async () => "unbound"));

    expect(rejected).toBeInstanceOf(ClientMutationTargetRequiredError);
    expect(invalidateClient).not.toHaveBeenCalled();
  });

  test("logs a safe repair requirement when conservative invalidation also fails", async () => {
    const databaseFailure = new Error("commit outcome unknown");
    const logger = createLogger();
    logger.error.mockImplementationOnce(() => {
      throw new Error("logger unavailable");
    });
    const mutation = createAdminClientMutation({
      invalidateRuntimeSnapshot: mock(async () => {
        throw new Error("redis://secret@cache.internal/runtime payload");
      }),
      logger,
      uow: {
        async transaction(callback) {
          await createSourceCommandTestUnitOfWork().transaction((tx) =>
            callback({
              ...tx,
              afterCommit: {
                bestEffort: () => undefined,
                required: () => undefined,
              },
            }),
          );
          throw databaseFailure;
        },
      },
    });
    const rejected = await captureRejection(
      mutation.transaction(async (_tx, bindTarget) => await bindTarget("canary-client", async () => "updated")),
    );

    expect(rejected).toBe(databaseFailure);
    expect(logger.error).toHaveBeenCalledWith(
      {
        clientCode: "canary-client",
        operation: "client_runtime_snapshot_invalidation",
        outcome: "repair_required",
      },
      "Client Runtime Snapshot requires explicit repair",
    );
  });
});
