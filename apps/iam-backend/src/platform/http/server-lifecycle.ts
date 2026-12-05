import process from "node:process";

export async function runWithCleanupOnError<T>(
  fn: () => Promise<T> | T,
  close: () => Promise<void>,
  failureMessage: string,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], failureMessage);
    }
    throw error;
  }
}

export function bindHttpServerWithCleanup(
  options: Bun.Serve.Options<undefined, never>,
  close: () => Promise<void>,
  failureMessage: string,
) {
  return runWithCleanupOnError(() => Bun.serve(options), close, failureMessage);
}

export async function serveHttpServer({
  listen,
  close,
  listenFailureMessage,
  onStarted,
  onStopping,
  onStopped,
  oncePerSignal = false,
  drainTimeoutMs = 5_000,
}: {
  listen: Bun.Serve.Options<undefined, never>;
  close: () => Promise<void>;
  listenFailureMessage: string;
  onStarted: (server: Bun.Server<undefined>) => void;
  onStopping?: () => void;
  onStopped?: () => void;
  oncePerSignal?: boolean;
  drainTimeoutMs?: number | null;
}) {
  const server = await bindHttpServerWithCleanup(listen, close, listenFailureMessage);
  const signals = ["SIGINT", "SIGTERM"] as const;
  const { promise: stopping, resolve: receivedSignal } = Promise.withResolvers<void>();
  for (const signal of signals) {
    if (oncePerSignal) process.once(signal, receivedSignal);
    else process.on(signal, receivedSignal);
  }

  function removeSignalListeners() {
    for (const signal of signals) process.off(signal, receivedSignal);
  }

  try {
    onStarted(server);
  } catch (error) {
    removeSignalListeners();
    throw error;
  }

  async function shutDown() {
    await stopping;
    try {
      onStopping?.();
      const drainDeadline =
        drainTimeoutMs === null ? undefined : setTimeout(() => void server.stop(true), drainTimeoutMs);
      try {
        await server.stop(false);
      } finally {
        clearTimeout(drainDeadline);
        await close();
      }
      onStopped?.();
    } finally {
      removeSignalListeners();
    }
  }

  return { stopped: shutDown() };
}
