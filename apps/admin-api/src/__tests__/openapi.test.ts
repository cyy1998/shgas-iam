import { describe, expect, test } from "bun:test";
import { createClientAdmissionAdapter } from "@admin-api/routes/admin/client-admission/client-admission.adapter";
import createApp from "@iam/api-core/core/create-app";
import pino from "pino";
import appConfig from "../../app.config";

function createDocsApp(nodeEnv = "development") {
  return createApp(appConfig, {
    env: { nodeEnv },
    logger: pino({ enabled: false }),
    routes: {},
    middlewares: {},
  });
}

describe("Admin API reference in-memory HTTP integration", () => {
  test("does not register Scalar or either schema in production", async () => {
    const app = createDocsApp("production");
    for (const path of ["/", "/admin/doc", "/rpc/doc"]) {
      const response = await app.fetch(new Request(`http://localhost${path}`));
      expect(response.status).toBe(404);
    }
  });

  test("serves the Scalar page, admin schema, and local browser bundle", async () => {
    const app = createDocsApp();

    const page = await app.request("http://localhost/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    expect(html).toContain("/admin/doc");
    expect(html).toContain("/static/scalar/api-reference.js");

    const schema = await app.request("http://localhost/admin/doc");
    expect(schema.status).toBe(200);
    expect(schema.headers.get("content-type")).toContain("application/json");
    expect(await schema.json()).toMatchObject({
      openapi: "3.1.0",
      info: { title: "管理端API", version: "1.0.0" },
    });

    const bundle = await app.request("http://localhost/static/scalar/api-reference.js");
    expect(bundle.status).toBe(200);
    expect((await bundle.arrayBuffer()).byteLength).toBeGreaterThan(1_000);
  });

  test("generates /admin/doc without recursion failure when client admission routes are mounted", async () => {
    const adapter = createClientAdmissionAdapter({} as never);
    const app = createApp(appConfig, {
      env: { nodeEnv: "development" },
      logger: pino({ enabled: false }),
      routes: { "/routes/admin/client-admission.index.ts": { default: adapter.rest } },
      middlewares: {},
    });

    const response = await app.request("http://localhost/admin/doc");
    expect(response.status).toBe(200);
    const document = (await response.json()) as {
      components?: { schemas?: Record<string, unknown> };
    };
    expect(document.components?.schemas?.UserDocumentFilterExpression).toBeDefined();
  });
});
