import { expect, test } from "bun:test";
import pino from "pino";
import createApp from "../create-app";
import { createRouter } from "../create-router";

test("the Scalar homepage loads a root tier's OpenAPI document on the same origin", async () => {
  const app = createApp(
    { openapi: true, tiers: [{ name: "integration", title: "Integration", basePath: "/", router: createRouter() }] },
    { logger: pino({ enabled: false }) },
  );

  const homepage = await app.request("/");
  const html = await homepage.text();
  expect(homepage.status).toBe(200);
  expect(html).toMatch(/"url":\s*"\/doc"/u);
  const document = await app.request("/doc");
  expect(document.status).toBe(200);
});

test("docs precede authentication, and earlier tiers and middleware keep their order", async () => {
  const root = createRouter();
  root.get("/api/health", (c) => c.text("healthy"));
  const api = createRouter();
  api.all("/*", (c) => c.text("private"));
  const app = createApp(
    {
      openapi: true,
      tiers: [
        { name: "root", title: "Root", basePath: "/", router: root },
        {
          name: "api",
          title: "API",
          basePath: "/api",
          router: api,
          middlewares: [
            async (c, next) => {
              c.header("X-First", "yes");
              await next();
            },
            async (c) => c.text("denied", 401),
          ],
        },
      ],
    },
    {
      logger: pino({ enabled: false }),
    },
  );

  const doc = await app.request("/api/doc");
  expect(doc.status).toBe(200);
  expect(await doc.json()).toMatchObject({ info: { title: "API" } });
  expect(doc.headers.has("X-First")).toBe(false);
  expect(await (await app.request("/api/health")).text()).toBe("healthy");
  const denied = await app.request("/api/private");
  expect(denied.status).toBe(401);
  expect(denied.headers.get("X-First")).toBe("yes");
});
