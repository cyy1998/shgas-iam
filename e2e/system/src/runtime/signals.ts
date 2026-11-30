export function captureE2EInterruptions(externalSignal?: AbortSignal) {
  const interruption = new AbortController();
  const signal = externalSignal ? AbortSignal.any([interruption.signal, externalSignal]) : interruption.signal;
  const interrupt = () => interruption.abort(new Error("E2E runtime received SIGINT"));
  const terminate = () => interruption.abort(new Error("E2E runtime received SIGTERM"));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  return {
    signal,
    dispose() {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
    },
  };
}
