import { describe, expect, mock, test } from "bun:test";
import { defineAdminApiMutationOperation } from "@admin-api/lib/admin-api-adapter";
import { addTestAdminAuthorizationMiddleware } from "@admin-api/test/admin-authorization";
import { AuthzForbiddenError } from "@iam/runtime/errors";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { validator } from "hono/validator";
import { z } from "zod";
import { createAdminRestAuthorizationHandler } from "../admin-authorization.context";
import type { AdminRestOperationSurface } from "../admin-rest-operation.surface";

function fixture(tierBasePath?: string, roles = ["iam:admin"], operationPath = "/operation") {
  const app = new Hono();
  const endpoint = { method: "POST", operationId: "admin.audit.search", path: operationPath } as const;
  const surface = {
    endpoints: [endpoint],
    match(method, path) {
      return method === endpoint.method && path === endpoint.path ? { ...endpoint, params: {} } : null;
    },
  } satisfies AdminRestOperationSurface;
  const errors: Error[] = [];
  app.onError((error, c) => {
    errors.push(error);
    return c.text(error.message, error instanceof AuthzForbiddenError ? 403 : 500);
  });
  addTestAdminAuthorizationMiddleware(app, roles);
  if (tierBasePath !== undefined) {
    const injectTierBasePath: MiddlewareHandler = async (c, next) => {
      c.set("tierBasePath", tierBasePath);
      await next();
    };
    app.use("/admin/*", injectTierBasePath);
  }
  app.use("/admin/*", createAdminRestAuthorizationHandler(surface));

  const validate = mock(() => ({}));
  const handler = mock(() => true);
  const validateJson = validator("json", validate);
  app.post("/admin/operation", validateJson, (c) => c.json(handler()));
  app.post("/admin/unclassified", validateJson, (c) => c.json(handler()));
  app.all(
    "/admin/wildcard/*",
    defineAdminApiMutationOperation({
      operationId: "admin.user.create",
      input: z.object({}),
      restInput: () => ({}),
      handler,
    }).toHandler(),
  );

  function post(path: string) {
    return app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
  }

  return { post, errors, validate, handler };
}

describe("Admin REST authorization middleware", () => {
  test.each([
    ["/admin", "/operation"],
    ["/", "/admin/operation"],
  ])("allows an authorized operation in tier %s to reach validation and the handler", async (basePath, path) => {
    const f = fixture(basePath, ["iam:admin"], path);

    const response = await f.post("/admin/operation");

    expect(response.status).toBe(200);
    expect(f.validate).toHaveBeenCalledTimes(1);
    expect(f.handler).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["/admin", "/operation"],
    ["/", "/admin/operation"],
  ])("denies an unauthorized operation in tier %s before validation", async (basePath, path) => {
    const f = fixture(basePath, ["iam:user"], path);

    const response = await f.post("/admin/operation");

    expect(response.status).toBe(403);
    expect(f.errors[0]).toBeInstanceOf(AuthzForbiddenError);
    expect(f.validate).not.toHaveBeenCalled();
    expect(f.handler).not.toHaveBeenCalled();
  });

  test.each([undefined, "", "/other", "/adm"])("denies a mounted route when tierBasePath is %p", async (basePath) => {
    const f = fixture(basePath);

    const response = await f.post("/admin/operation");

    expect(response.status).toBe(403);
    expect(f.errors[0]).toBeInstanceOf(AuthzForbiddenError);
    expect(f.validate).not.toHaveBeenCalled();
    expect(f.handler).not.toHaveBeenCalled();
  });

  test.each(["/admin/unclassified", "/admin/wildcard/matched"])(
    "denies a mounted route missing from the authorization surface at %s",
    async (path) => {
      const f = fixture("/admin");

      const response = await f.post(path);

      expect(response.status).toBe(403);
      expect(f.errors[0]).toBeInstanceOf(AuthzForbiddenError);
      expect(f.validate).not.toHaveBeenCalled();
      expect(f.handler).not.toHaveBeenCalled();
    },
  );

  test("lets an unmatched request reach Hono's 404", async () => {
    const f = fixture("/admin");

    const response = await f.post("/admin/nonexistent");

    expect(response.status).toBe(404);
  });
});
