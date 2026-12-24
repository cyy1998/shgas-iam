import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import { type CustomSso, CustomSsoExchangeFailure } from "@backend/protocols/custom-sso/sso";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { Handler } from "hono";
import { SsoTokenResultSchema } from "./sso.schema";
import { createCustomSsoTokenEndpointHandler, type TokenFailureReporter } from "./token-endpoint";

export function createTokenHandler(deps: {
  custom: Pick<CustomSso, "exchange">;
  retryAfterSeconds: number;
  trustProxy: boolean;
  reportExchangeFailure?: TokenFailureReporter<CustomSsoExchangeFailure>;
}): Handler {
  return createCustomSsoTokenEndpointHandler({
    retryAfterSeconds: deps.retryAfterSeconds,
    trustProxy: deps.trustProxy,
    outcomeHeader: "X-IAM-Code-Consumption",
    failureType: CustomSsoExchangeFailure,
    getOutcome: (failure) => failure.consumption,
    reportFailure: deps.reportExchangeFailure,
    execute(c, client, form, invalidRequest) {
      const invalidParameters =
        invalidRequest ||
        form.getAll("code").length !== 1 ||
        form.getAll("redirect_uri").length !== 1 ||
        form.getAll("code_verifier").length > 1 ||
        [...form.keys()].some((key) => key !== "code" && key !== "redirect_uri" && key !== "code_verifier");
      return deps.custom.exchange(
        {
          ...client,
          code: form.get("code") ?? "",
          redirectUri: form.get("redirect_uri"),
          codeVerifier: form.get("code_verifier") ?? undefined,
          requestContext: getAuditRequestContext(c, "sso-api"),
          invalidParameters,
        },
        (result) => c.json(resp.ok(SsoTokenResultSchema.parse(result)), HttpStatusCodes.OK),
      );
    },
  });
}
