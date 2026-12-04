import type { AnyRouter } from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { logTrpcRequestError } from "@backend/surfaces/admin/lib/request-log";
import { createTRPCContext } from "@backend/surfaces/admin/lib/trpc";
import type { AnyTRPCRouter } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";

export function createTrpcRoute(appRouter: AnyTRPCRouter): AnyRouter {
  return createRouter().all("/*", async (c) => {
    return await fetchRequestHandler({
      endpoint: "/rpc",
      req: c.req.raw,
      router: appRouter,
      createContext: () => createTRPCContext({ honoCtx: c }),
      onError({ error, path, type }) {
        logTrpcRequestError(c, error, path, type);
      },
    });
  }) as AnyRouter;
}
