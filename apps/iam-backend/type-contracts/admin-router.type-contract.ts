import type { AppRouter } from "@backend/surfaces/admin/trpc/trpc.router";
import type { AppRouter as AdminAppRouterContract } from "@iam/contracts-directory/admin-router";
import type { AnyTRPCRouter, inferRouterInputs, inferRouterOutputs } from "@trpc/server";

type ClientContract<Router extends AnyTRPCRouter> = {
  procedures: Router["_def"]["record"];
  inputs: inferRouterInputs<Router>;
  outputs: inferRouterOutputs<Router>;
  error: Router["_def"]["_config"]["$types"]["errorShape"];
  transformer: Router["_def"]["_config"]["$types"]["transformer"];
};

type AssertAssignable<Expected, Actual extends Expected> = Actual;

export type AssertAdminRouterMatchesContract = [
  AssertAssignable<ClientContract<AdminAppRouterContract>, ClientContract<AppRouter>>,
  AssertAssignable<ClientContract<AppRouter>, ClientContract<AdminAppRouterContract>>,
];
