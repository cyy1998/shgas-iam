import { describe, expect, test } from "bun:test";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import { captureRejection } from "@iam/test-support/assertions";

describe("Admin mutation failure boundary", () => {
  test("preserves the business result when an after-commit task fails", async () => {
    const events: string[] = [];
    const mutation = createAdminMutation(
      createUnitOfWork({
        db: {
          transaction: async <T>(callback: (tx: object) => Promise<T>) => {
            const result = await callback({});
            events.push("commit");
            return result;
          },
        },
        createTxPorts: () => ({}),
        logger: { warn: () => undefined },
      }),
    );
    const result = await mutation.transaction(async (tx) => {
      events.push("write");
      tx.afterCommit.bestEffort("test-task", () => {
        events.push("afterCommit");
        throw new Error("unavailable");
      });
      return { changed: true, result: null };
    });
    expect(events).toEqual(["write", "commit", "afterCommit"]);
    expect(result).toEqual({ changed: true, result: null });
  });

  test("ordinary errors remain unchanged and lock-miss never executes the domain command", async () => {
    const missing = new Error("missing");
    let executed = false;
    const mutation = createAdminMutation(
      createUnitOfWork({
        db: { transaction: async <T>(callback: (tx: object) => Promise<T>) => callback({}) },
        createTxPorts: () => ({}),
        logger: { warn: () => undefined },
      }),
    );
    const failure = await captureRejection(
      mutation.locked(
        async () => null,
        () => missing,
        async () => {
          executed = true;
          return { changed: true, result: null };
        },
      ),
    );
    expect(failure).toBe(missing);
    expect(executed).toBe(false);
  });
});
