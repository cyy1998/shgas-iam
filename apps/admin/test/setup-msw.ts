import { afterAll, aroundEach, beforeAll } from "vitest";
import { server } from "./mocks/server";

export function registerMswLifecycle() {
  beforeAll(() => {
    server.listen({ onUnhandledFrame: "error" });
  });

  aroundEach((runTest) => server.boundary(runTest)());

  afterAll(() => {
    server.close();
  });
}
