import type { createSubjectAccessOperations } from "@backend/identity/subject-access";
import type { createRouter } from "@backend/platform/http/core/create-router";
import { sensitiveNoStore } from "@backend/platform/http/http";
import { type CustomSso, type CustomSsoOperations, CustomSsoRefreshFailure } from "@backend/protocols/custom-sso/sso";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { Handler } from "hono";
import { tokenRefresh } from "./sso.routes";
import { SsoTokenRefreshResultSchema } from "./sso.schema";
import { createCustomSsoTokenEndpointHandler, type TokenFailureReporter } from "./token-endpoint";

interface TokenRefreshHandlerOptions {
  custom: {
    forOperation: (operation: Parameters<CustomSsoOperations["forOperation"]>[0]) => Pick<CustomSso, "refresh">;
  };
  operations: ReturnType<typeof createSubjectAccessOperations>;
  retryAfterSeconds: number;
  trustProxy: boolean;
  reportRefreshFailure?: TokenFailureReporter<CustomSsoRefreshFailure>;
}

export function createTokenRefreshHandler(deps: TokenRefreshHandlerOptions): Handler {
  return createCustomSsoTokenEndpointHandler({
    retryAfterSeconds: deps.retryAfterSeconds,
    trustProxy: deps.trustProxy,
    outcomeHeader: "X-IAM-Refresh-Outcome",
    failureType: CustomSsoRefreshFailure,
    getOutcome: (failure) => failure.outcome,
    reportFailure: deps.reportRefreshFailure,
    execute(c, client, form, invalidRequest) {
      const invalidParameters =
        invalidRequest ||
        form.getAll("refresh_token").length !== 1 ||
        [...form.keys()].some((key) => key !== "refresh_token");
      return deps.operations.run((operation) =>
        deps.custom
          .forOperation(operation)
          .refresh({ ...client, refreshToken: form.get("refresh_token") ?? "", invalidParameters }, (result) =>
            c.json(resp.ok(SsoTokenRefreshResultSchema.parse(result)), HttpStatusCodes.OK),
          ),
      );
    },
  });
}

export function registerTokenRefreshRoute(
  router: ReturnType<typeof createRouter>,
  options: TokenRefreshHandlerOptions,
) {
  router.openAPIRegistry.registerPath(tokenRefresh);
  router.post(tokenRefresh.path, sensitiveNoStore, createTokenRefreshHandler(options));
}
