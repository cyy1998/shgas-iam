import type { AdminAuthorizationPolicy, HrAdministrationScope } from "@backend/directory/authorization/admin";
import type { AnyRouter } from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { getRequestId } from "@backend/platform/http/core/request-context";
import { isAdminOperationNoStore } from "@backend/surfaces/admin/lib/admin-api-adapter";
import { logTrpcRequestError } from "@backend/surfaces/admin/lib/request-log";
import type { TRPCAppContext } from "@backend/surfaces/admin/lib/trpc";
import type { AdminBindings } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { createAdminAuditContextFromHono } from "@backend/surfaces/admin/middlewares/audit-context";
import type { AnyTRPCRouter } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import type { Context } from "hono";

function createTRPCContext({
  honoCtx,
  authorizationPolicy,
}: {
  honoCtx: Context<AdminBindings>;
  authorizationPolicy?: AdminAuthorizationPolicy;
}): TRPCAppContext {
  const actor = honoCtx.get("adminActor");
  const requestId = getRequestId(honoCtx);
  let hrScopePromise: Promise<HrAdministrationScope | null> | undefined;

  return {
    requestId,
    actor,
    auditContext: actor ? createAdminAuditContextFromHono(honoCtx, actor) : undefined,
    authorizationPolicy,
    memoizeHrScope: (loadScope) => (hrScopePromise ??= loadScope()),
  };
}

function collectNoStorePaths(appRouter: AnyTRPCRouter): ReadonlySet<string> {
  const procedures = (appRouter as { _def?: { procedures?: Record<string, unknown> } })._def?.procedures;
  if (!procedures) return new Set();
  return new Set(
    Object.entries(procedures)
      .filter(([, procedure]) => isAdminOperationNoStore(procedure))
      .map(([path]) => path),
  );
}

export function createTrpcRoute(
  appRouter: AnyTRPCRouter,
  options?: { authorizationPolicy?: AdminAuthorizationPolicy },
): AnyRouter {
  const noStorePaths = collectNoStorePaths(appRouter);
  const route = createRouter<AdminBindings>();
  route.all("/*", async (c) => {
    return await fetchRequestHandler({
      endpoint: "/rpc",
      req: c.req.raw,
      router: appRouter,
      createContext: () => createTRPCContext({ honoCtx: c, authorizationPolicy: options?.authorizationPolicy }),
      responseMeta({ paths }) {
        if (paths?.some((path) => noStorePaths.has(path))) {
          return { headers: { "Cache-Control": "no-store" } };
        }
        return {};
      },
      onError({ error, path, type }) {
        logTrpcRequestError(c, error, path, type);
      },
    });
  });
  return route;
}
