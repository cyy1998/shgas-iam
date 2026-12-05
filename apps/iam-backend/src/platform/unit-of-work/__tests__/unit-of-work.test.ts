import { describe, expect, mock, test } from "bun:test";
import { createUnitOfWork, NestedUnitOfWorkError } from "@backend/platform/unit-of-work";
import { createImmediateUnitOfWork } from "@backend/platform/unit-of-work/testing";
import { captureRejection } from "@iam/test-support/assertions";

function createLogger() {
  return {
    warn: mock((_obj: Record<string, unknown>, _msg: string) => undefined),
  };
}

function createTransactionalDb<Tx>(tx: Tx) {
  return {
    async transaction<T>(callback: (transaction: Tx) => Promise<T>): Promise<T> {
      return await callback(tx);
    },
  };
}

describe("createUnitOfWork", () => {
  test.each(["same factory", "different factory"] as const)(
    "rejects a nested transaction from the %s",
    async (factory) => {
      const create = () =>
        createUnitOfWork({
          db: createTransactionalDb({}),
          logger: createLogger(),
          createTxPorts: () => ({}),
        });
      const outer = create();
      const inner = factory === "same factory" ? outer : create();
      const innerCallback = mock(async () => "nested");

      const caught = await captureRejection(
        outer.transaction(async () => {
          await Promise.resolve();
          return await inner.transaction(innerCallback);
        }),
      );

      expect(caught).toBeInstanceOf(NestedUnitOfWorkError);
      expect(innerCallback).not.toHaveBeenCalled();
    },
  );

  test("allows independent transactions to overlap", async () => {
    const uow = createUnitOfWork({
      db: createTransactionalDb({}),
      logger: createLogger(),
      createTxPorts: () => ({}),
    });
    const firstMayFinish = Promise.withResolvers<void>();
    const first = uow.transaction(async () => {
      await firstMayFinish.promise;
      return "first";
    });

    try {
      const second = await uow.transaction(async () => "second");
      expect(second).toBe("second");
    } finally {
      firstMayFinish.resolve();
      expect(await first).toBe("first");
    }
  });

  test("allows a new transaction in an after-commit task", async () => {
    const events: string[] = [];
    const uow = createUnitOfWork({
      db: {
        async transaction<T>(callback: (tx: object) => Promise<T>) {
          const result = await callback({});
          events.push("commit");
          return result;
        },
      },
      logger: createLogger(),
      createTxPorts: () => ({}),
    });

    await uow.transaction(async ({ afterCommit }) => {
      afterCommit.bestEffort("new transaction", () =>
        uow.transaction(async () => {
          events.push("new transaction");
        }),
      );
    });

    expect(events).toEqual(["commit", "new transaction", "commit"]);
  });

  test("allows a continuation created inside a transaction to open a new transaction after commit", async () => {
    const events: string[] = [];
    const uow = createUnitOfWork({
      db: {
        async transaction<T>(callback: (tx: object) => Promise<T>) {
          const result = await callback({});
          events.push("commit");
          return result;
        },
      },
      logger: createLogger(),
      createTxPorts: () => ({}),
    });
    const releaseContinuation = Promise.withResolvers<void>();
    let continuation: Promise<string> | undefined;

    await uow.transaction(async () => {
      continuation = releaseContinuation.promise.then(() =>
        uow.transaction(async () => {
          events.push("continuation transaction");
          return "continuation";
        }),
      );
    });

    releaseContinuation.resolve();
    expect(await continuation).toBe("continuation");
    expect(events).toEqual(["commit", "continuation transaction", "commit"]);
  });

  test("propagates the adapter error if rollback fails", async () => {
    const callbackFailure = new Error("callback failed");
    const rollbackFailure = new Error("rollback transport failed");
    const uow = createUnitOfWork({
      db: {
        async transaction<T>(callback: (tx: object) => Promise<T>) {
          try {
            await callback({});
          } catch {
            throw rollbackFailure;
          }
          throw new Error("expected callback failure");
        },
      },
      logger: createLogger(),
      createTxPorts: () => ({}),
    });

    const caught = await uow
      .transaction(async () => {
        throw callbackFailure;
      })
      .catch((error) => error);

    expect(caught).toBe(rollbackFailure);
  });

  test("propagates a failed commit and discards registered tasks", async () => {
    const commitFailure = new Error("commit response lost");
    const uow = createUnitOfWork({
      db: {
        async transaction<T>(callback: (tx: object) => Promise<T>) {
          await callback({});
          throw commitFailure;
        },
      },
      logger: createLogger(),
      createTxPorts: () => ({}),
    });

    const task = mock(() => undefined);
    const caught = await captureRejection(
      uow.transaction(async (tx) => {
        tx.afterCommit.bestEffort("skipped", task);
      }),
    );
    expect(task).not.toHaveBeenCalled();

    expect(caught).toBe(commitFailure);
  });

  test("runs after-commit tasks after a committed transaction in registration order", async () => {
    const events: string[] = [];
    const logger = createLogger();
    const db = createTransactionalDb({ id: 1 });
    const uow = createUnitOfWork({
      db,
      logger,
      createTxPorts: (tx) => ({ tx }),
    });

    const result = await uow.transaction(async (tx) => {
      events.push(`callback:${tx.tx.id}`);
      tx.afterCommit.bestEffort("task.one", async () => {
        events.push("task.one");
      });
      tx.afterCommit.bestEffort("task.two", async () => {
        events.push("task.two");
      });
      tx.afterCommit.bestEffort("task.three", () => {
        events.push("task.three");
      });
      return "ok";
    });

    expect(result).toBe("ok");
    expect(events).toEqual(["callback:1", "task.one", "task.two", "task.three"]);
    expect(logger.warn).toHaveBeenCalledTimes(0);
  });

  test("shares transaction lifecycle with the port factory", async () => {
    const events: string[] = [];
    const logger = createLogger();
    const observability = {
      requestId: "req-lifecycle",
      traceId: "22222222222222222222222222222222",
    };
    const db = {
      async transaction<T>(callback: (tx: { id: number }) => Promise<T>): Promise<T> {
        const result = await callback({ id: 1 });
        events.push("commit");
        return result;
      },
    };
    const uow = createUnitOfWork({
      db,
      logger,
      createTxPorts: (tx, lifecycle) => {
        lifecycle.afterCommit.bestEffort("factory.task", () => {
          events.push("factory.task");
        });
        return {
          tx,
          factoryAfterCommit: lifecycle.afterCommit,
          factoryObservability: lifecycle.observability,
        };
      },
    });

    const result = await uow.transaction(
      async (tx) => {
        events.push(`callback:${tx.tx.id}`);
        expect(tx.factoryAfterCommit).toBe(tx.afterCommit);
        expect(tx.factoryObservability).toBe(observability);
        tx.afterCommit.bestEffort("callback.best-effort", () => {
          events.push("callback.best-effort");
        });
        return "ok";
      },
      { observability },
    );

    expect(result).toBe("ok");
    expect(events).toEqual(["callback:1", "commit", "factory.task", "callback.best-effort"]);
  });

  test("does not run after-commit tasks when the transaction callback fails", async () => {
    const events: string[] = [];
    const logger = createLogger();
    const db = createTransactionalDb({});
    const uow = createUnitOfWork({
      db,
      logger,
      createTxPorts: (_tx, lifecycle) => {
        lifecycle.afterCommit.bestEffort("factory.task", () => {
          events.push("factory.task");
        });
        return {};
      },
    });
    const failure = new Error("rollback");

    const caught = await captureRejection(
      uow.transaction(async (tx) => {
        tx.afterCommit.bestEffort("callback.task", () => {
          events.push("callback.task");
        });
        throw failure;
      }),
    );
    expect(caught).toBe(failure);

    expect(events).toEqual([]);
    expect(logger.warn).toHaveBeenCalledTimes(0);
  });
});

describe("createImmediateUnitOfWork", () => {
  test("preserves the business result and observability context when best-effort work fails", async () => {
    const logger = createLogger();
    const failure = new Error("best failed");
    const nextTask = mock(() => undefined);
    const uow = createImmediateUnitOfWork({ value: 1 }, { logger });

    const result = await uow.transaction(
      async (tx) => {
        tx.afterCommit.bestEffort("best.fail", () => {
          throw failure;
        });
        tx.afterCommit.bestEffort("next", nextTask);
        return "ok";
      },
      {
        observability: {
          requestId: "req-test",
          traceId: "trace-test",
        },
      },
    );

    expect(result).toBe("ok");
    expect(nextTask).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]).toEqual([
      {
        afterCommit: "best.fail",
        err: failure,
        requestId: "req-test",
        traceId: "trace-test",
      },
      "best-effort afterCommit task failed",
    ]);
  });
});
