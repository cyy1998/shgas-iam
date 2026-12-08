import { describe, expect, test } from "bun:test";
import process from "node:process";
import { captureRejection } from "@iam/test-support/assertions";
import { bindHttpServerWithCleanup, runWithCleanupOnError, serveHttpServer } from "../server-lifecycle";

describe("HTTP server lifecycle", () => {
  test("returns a successful startup without closing resources", async () => {
    let closed = false;
    const result = await runWithCleanupOnError(
      () => "ready",
      async () => {
        closed = true;
      },
      "startup and cleanup failed",
    );
    expect(result).toBe("ready");
    expect(closed).toBe(false);
  });

  test("reports both the startup and cleanup failures", async () => {
    const startupError = new Error("failed to configure app");
    const closeError = new Error("failed to close resources");
    const failure = await captureRejection(
      runWithCleanupOnError(
        async () => {
          throw startupError;
        },
        async () => {
          throw closeError;
        },
        "startup and cleanup failed",
      ),
    );

    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure).toMatchObject({
      message: "startup and cleanup failed",
      errors: [startupError, closeError],
    });
  });

  test("closes resources when Bun cannot bind the listen address", async () => {
    const listen = { hostname: "127.0.0.1", port: 0, fetch: () => new Response("ready") };
    const occupied = Bun.serve(listen);
    let closed = false;
    try {
      const failure = await captureRejection(
        bindHttpServerWithCleanup(
          { ...listen, port: occupied.port },
          async () => {
            closed = true;
          },
          "listen and cleanup failed",
        ),
      );
      expect(failure).toMatchObject({ code: "EADDRINUSE" });
      expect(closed).toBe(true);
    } finally {
      await occupied.stop(true);
    }
  });

  test("serves requests and closes before invoking the shutdown callback", async () => {
    const listenerCounts = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const baseline = listenerCounts();
    let url: URL | undefined;
    const shutdown: string[] = [];
    const { stopped } = await serveHttpServer({
      listen: { hostname: "127.0.0.1", port: 0, fetch: () => new Response("ready") },
      close: async () => {
        shutdown.push("close");
      },
      listenFailureMessage: "listen and cleanup failed",
      onStarted: (server) => {
        url = server.url;
      },
      onStopping: () => {
        shutdown.push("stopping");
      },
      onStopped: () => {
        shutdown.push("stopped");
      },
    });
    try {
      if (url === undefined) throw new Error("HTTP server returned before listening");
      expect(shutdown).toEqual([]);
      const response = await fetch(url);
      expect(await response.text()).toBe("ready");
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await stopped;
    }

    expect(shutdown).toEqual(["stopping", "close", "stopped"]);
    expect(listenerCounts()).toEqual(baseline);
  });

  test("rejects requests beyond the configured body limit", async () => {
    const address = Promise.withResolvers<URL>();
    const { stopped } = await serveHttpServer({
      listen: {
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => new Response(await request.text()),
      },
      transport: { idleTimeoutSeconds: 0, maxRequestBodyBytes: 1_024 },
      close: async () => {},
      listenFailureMessage: "listen and cleanup failed",
      onStarted: (server) => address.resolve(server.url),
    });
    try {
      const url = await address.promise;
      const reply = await fetch(url, { method: "POST", body: "permitted" });
      expect(await reply.text()).toBe("permitted");
      const oversized = await fetch(url, { method: "POST", body: "x".repeat(1_025) });
      expect(oversized.status).toBe(413);
      await oversized.body?.cancel();
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await stopped;
    }
  });
});
