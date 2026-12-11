import type { AdminAuthorizationPolicy } from "@backend/directory/authorization/admin";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { createTrpcRoute } from "@backend/surfaces/admin/routes/trpc/trpc.index";
import type { Hono } from "hono";
import { z } from "zod";
import type { AdminBindings } from "../middlewares/admin-bindings";
import { testAdminAuthorizationPolicy } from "./admin-authorization";

export function mountAdminRpc(
  app: Hono<AdminBindings>,
  procedures: Parameters<typeof router>[0],
  options?: { authorizationPolicy?: AdminAuthorizationPolicy | null },
) {
  const policy = options?.authorizationPolicy;
  app.route(
    "/rpc",
    createTrpcRoute(router({ admin: router(procedures) }), {
      authorizationPolicy: policy === undefined ? testAdminAuthorizationPolicy : (policy ?? undefined),
    }),
  );
}

export function requestAdminQuery(
  app: Pick<Hono, "request">,
  procedure: string,
  input: unknown,
  headers?: RequestInit["headers"],
) {
  const search = input === undefined ? "" : `?${new URLSearchParams({ input: JSON.stringify(input) })}`;
  return app.request(`/rpc/${procedure}${search}`, { headers });
}

export function requestAdminMutation(
  app: Pick<Hono, "request">,
  procedure: string,
  input: unknown,
  headers?: RequestInit["headers"],
) {
  return requestAdminMutationBody(app, procedure, JSON.stringify(input), headers);
}

export function requestAdminMutationBody(
  app: Pick<Hono, "request">,
  procedure: string,
  body: string,
  headers?: RequestInit["headers"],
) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("content-type", "application/json");
  return app.request(`/rpc/${procedure}`, { method: "POST", headers: requestHeaders, body });
}

export async function readAdminResult(response: Response) {
  const body = z.object({ result: z.object({ data: z.unknown() }) }).parse(await response.json());
  return body.result.data;
}

export async function readAdminError(response: Response) {
  const body = z.object({ error: z.object({ data: z.record(z.string(), z.unknown()) }) }).parse(await response.json());
  return body.error.data;
}
