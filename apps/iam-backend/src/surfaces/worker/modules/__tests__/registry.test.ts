import { describe, expect, mock, test } from "bun:test";
import type { WorkerModule } from "@backend/surfaces/worker/modules/registry";
import {
  closeWorkerModules,
  resolveModuleKeys,
  selectModules,
  selectQueueRegistrations,
} from "@backend/surfaces/worker/modules/registry";

function module(key: string, closeOrder: string[] = []): WorkerModule {
  return {
    key,
    queueRegistrations: [{ moduleKey: key, queueName: `${key}-queue`, queue: {} }],
    startConsumers: mock(async () => {}),
    close: mock(async () => {
      closeOrder.push(key);
    }),
  };
}

describe("worker module registry", () => {
  test("selects all, none, and explicit module keys", () => {
    const modules = [module("user-document")];

    expect(resolveModuleKeys({ mode: "all", keys: [] }, modules)).toEqual(["user-document"]);
    expect(resolveModuleKeys({ mode: "none", keys: [] }, modules)).toEqual([]);
    expect(selectModules({ mode: "list", keys: ["user-document"] }, modules).map((item) => item.key)).toEqual([
      "user-document",
    ]);
    expect(selectQueueRegistrations({ mode: "all", keys: [] }, modules)).toEqual([
      { moduleKey: "user-document", queueName: "user-document-queue", queue: {} },
    ]);
  });

  test("rejects unknown module keys", () => {
    expect(() => resolveModuleKeys({ mode: "list", keys: ["missing"] }, [module("user-document")])).toThrow(
      "Unknown worker module key(s): missing",
    );
  });

  test("closes modules in reverse order", async () => {
    const closeOrder: string[] = [];
    const first = module("first", closeOrder);
    const second = module("second", closeOrder);

    await closeWorkerModules([first, second]);

    expect(closeOrder).toEqual(["second", "first"]);
  });

  test("attempts every module in reverse order and reports each failure", async () => {
    const closeOrder: string[] = [];
    const first = module("first", closeOrder);
    const middle = module("middle", closeOrder);
    const last = module("last", closeOrder);
    const firstError = new Error("first close failed");
    const lastError = new Error("last close failed");
    first.close = async () => {
      closeOrder.push("first");
      throw firstError;
    };
    last.close = () => {
      closeOrder.push("last");
      throw lastError;
    };

    let failure: unknown;
    try {
      await closeWorkerModules([first, middle, last]);
    } catch (error) {
      failure = error;
    }

    expect(closeOrder).toEqual(["last", "middle", "first"]);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure).toMatchObject({ errors: [lastError, firstError] });
  });
});

test("logout is selectable independently and contributes no dashboard queue", () => {
  const logout = { ...module("oidc-backchannel-logout"), queueRegistrations: [] };
  const document = module("user-document");
  const modules = [document, logout];
  expect(selectModules({ mode: "list", keys: [logout.key] }, modules)).toEqual([logout]);
  expect(selectQueueRegistrations({ mode: "all", keys: [] }, modules)).toEqual(document.queueRegistrations);
});
