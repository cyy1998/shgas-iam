import { describe, expect, mock, test } from "bun:test";
import { createSourceCommandTestUnitOfWork } from "@backend/directory/admin/__tests__/source-command-fixture";
import { captureRejection } from "@iam/test-support/assertions";
import { ClientMutationTargetRequiredError, createAdminClientMutation } from "../internal/client-mutation";

describe("Admin Client target-bound mutation", () => {
  test("rejects a successful transaction callback that never binds a Client target", async () => {
    const invalidateClient = mock(async () => undefined);
    const mutation = createAdminClientMutation({
      invalidateRuntimeSnapshot: invalidateClient,
      uow: createSourceCommandTestUnitOfWork(),
    });
    const rejected = await captureRejection(mutation.transaction(async () => "unbound"));

    expect(rejected).toBeInstanceOf(ClientMutationTargetRequiredError);
    expect(invalidateClient).not.toHaveBeenCalled();
  });

  test("keeps a committed result when Snapshot and generic invalidations fail", async () => {
    const snapshotInvalidation = mock(async () => {
      throw new Error("snapshot unavailable");
    });
    const genericInvalidation = mock(async () => {
      throw new Error("generic cache unavailable");
    });
    const mutation = createAdminClientMutation({
      invalidateRuntimeSnapshot: snapshotInvalidation,
      uow: createSourceCommandTestUnitOfWork(),
    });
    const result = await mutation.transaction(async (_tx, bindTarget) =>
      bindTarget("canary-client", async (registerGenericCacheInvalidation) => {
        registerGenericCacheInvalidation(genericInvalidation);
        return "updated";
      }),
    );

    expect(result).toBe("updated");
    expect(snapshotInvalidation).toHaveBeenCalledWith("canary-client");
    expect(genericInvalidation).toHaveBeenCalledTimes(1);
  });

  test("returns the original error when COMMIT is unconfirmed without invalidating", async () => {
    const databaseFailure = new Error("commit outcome unknown");
    const invalidateClient = mock(async () => undefined);
    const mutation = createAdminClientMutation({
      invalidateRuntimeSnapshot: invalidateClient,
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
      mutation.transaction(async (_tx, bindTarget) => bindTarget("canary-client", async () => "updated")),
    );

    expect(rejected).toBe(databaseFailure);
    expect(invalidateClient).not.toHaveBeenCalled();
  });
});
