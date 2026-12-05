type Closeable = { close(): Promise<void> };

export function createDocumentWorkerLifecycle<Consumer extends Closeable>(input: {
  documentName: string;
  queue: Closeable;
  createConsumer(): Consumer;
  attachListeners(consumer: Consumer): void;
}) {
  let consumer: Consumer | undefined;
  let closing: Promise<void> | undefined;

  async function closeResources() {
    const failures: unknown[] = [];
    if (consumer) {
      try {
        await consumer.close();
      } catch (error) {
        failures.push(error);
      }
      consumer = undefined;
    }
    try {
      await input.queue.close();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw new AggregateError(failures, `${input.documentName} document worker shutdown failed`);
  }

  return {
    async startConsumers() {
      if (closing) throw new Error(`${input.documentName} document worker module is closed`);
      if (consumer) return;
      consumer = input.createConsumer();
      input.attachListeners(consumer);
    },
    close() {
      closing ??= closeResources();
      return closing;
    },
  };
}
