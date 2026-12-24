import { BadRequestError } from "@backend/platform/runtime/errors";
import type { ContinuationOptions } from "../authentication-continuation";
import { createLoginContinuation, type LoginOptions } from "../login-continuation";
import { createCustomSsoAuthorizationContext } from "./protocol/continuation";
import { createCustomSsoState } from "./protocol/state";
import { authenticateCustomSsoToken } from "./protocol/token-authentication";

export { InvalidSsoClientError } from "./authorization.error";
export { createTrustedSsoResumeStore } from "./protocol/state";
export { shouldPreserveCustomSsoSessionCookie } from "./protocol-validation.error";

export function createCustomSsoLoginContinuation(options: LoginOptions) {
  const state = createCustomSsoState(options.db);
  const { inspectLoginContinuation } = createCustomSsoAuthorizationContext(options, state);
  return createLoginContinuation(
    inspectLoginContinuation,
    state.bindSession,
    () => new BadRequestError("登录请求已失效，请返回应用重新发起登录"),
  );
}

export function createCustomSsoPublicTokenAuthenticator({ kernel, clients }: ContinuationOptions) {
  return {
    authenticatePublicToken(bearer: string, clientCode: string) {
      return kernel.run(async (sessions) => {
        const { observation } = await authenticateCustomSsoToken({ sessions, clients, bearer, clientCode });
        return {
          subjectIdentifier: observation.subject.subjectIdentifier,
          authenticatedClientCode: clientCode,
        };
      });
    },
  };
}
