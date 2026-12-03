export async function captureRejection(operation: PromiseLike<unknown>): Promise<unknown> {
  try {
    await operation;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the operation to reject");
}

export async function expectRejection<T>(operation: PromiseLike<unknown>, assert: (error: unknown) => T): Promise<T> {
  return assert(await captureRejection(operation));
}

export function createDeferredLatch() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { wait: () => promise, release: resolve };
}

export function releaseTogether<T>(operations: readonly (() => T | PromiseLike<T>)[]): Promise<Awaited<T>[]> {
  const latch = createDeferredLatch();
  const pending = operations.map(async (operation) => {
    await latch.wait();
    return operation();
  });
  latch.release();
  return Promise.all(pending);
}
