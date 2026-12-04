import { router } from "@backend/surfaces/admin/lib/trpc";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import type { AdminRouter } from "./routers/admin";

export function createAppRouter(adminRouter: AdminRouter) {
  return router({
    admin: adminRouter,
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;
export type AppRouterInputs = inferRouterInputs<AppRouter>;
export type AppRouterOutputs = inferRouterOutputs<AppRouter>;
