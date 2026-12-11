import { afterAll, aroundEach, beforeAll } from "vitest";
import { server } from "./mocks/server";

export function registerMswLifecycle() {
  beforeAll(() => {
    server.listen({ onUnhandledFrame: "error" });
  });

  aroundEach((runTest) => runTest().finally(() => server.resetHandlers()));

  afterAll(() => {
    server.close();
  });
}
