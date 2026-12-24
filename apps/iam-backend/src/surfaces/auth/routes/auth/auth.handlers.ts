import type {
  CreatePrincipalSession,
  LoginCredentialParser,
  LoginWithMobileUseCase,
  LoginWithPasswordUseCase,
} from "@backend/identity/authentication/login";
import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import { setGlobalSessionCookie } from "@backend/platform/http/http";
import { exposeImageCaptchaTicket } from "@backend/surfaces/auth/middlewares/image-captcha-response";
import { IMAGE_CAPTCHA_PROOF_HEADER } from "@iam/contracts-auth";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { Context } from "hono";
import type { LoginHandles } from "./auth.routes";
import type { AuthRouteHandler } from "./auth.type";

export interface CreateAuthHandlersDeps {
  prepareLogin(c: Context, handles: LoginHandles): Promise<CreatePrincipalSession>;
  authentication: {
    loginWithMobile: Pick<LoginWithMobileUseCase, "execute">;
    loginWithPassword: Pick<LoginWithPasswordUseCase, "execute">;
  };
  loginCredentialParser: Pick<LoginCredentialParser, "parseLoginPasswordCredential">;
  cookieSecure: boolean;
}

export function createRootAuthHandlers(deps: CreateAuthHandlersDeps) {
  async function loginOptions(c: Context, handles: LoginHandles) {
    return {
      requestContext: getAuditRequestContext(c, "auth-api"),
      createPrincipalSession: await deps.prepareLogin(c, handles),
    };
  }

  const loginPassword: AuthRouteHandler<"loginPassword"> = async (c) => {
    const { credential, capToken, oidcReturn, ssoReturn } = c.req.valid("json");
    const options = await loginOptions(c, { oidcReturn, ssoReturn });
    const { username, password } = await deps.loginCredentialParser.parseLoginPasswordCredential(credential);
    const imageCaptchaProof = c.req.header(IMAGE_CAPTCHA_PROOF_HEADER);
    const data = await deps.authentication.loginWithPassword
      .execute({ capToken, password, username, ...(imageCaptchaProof && { imageCaptchaProof }) }, options)
      .catch((error: unknown) => exposeImageCaptchaTicket(c, error));
    setGlobalSessionCookie(c, data, deps.cookieSecure);
    return c.json(
      resp.ok({ nextStep: data.isMobileSet ? "continue" : "suggest_mobile_binding" } as const),
      HttpStatusCodes.OK,
    );
  };

  const loginMobile: AuthRouteHandler<"loginMobile"> = async (c) => {
    const { oidcReturn, ssoReturn, phoneNumber, code, capToken } = c.req.valid("json");
    const options = await loginOptions(c, { oidcReturn, ssoReturn });
    const imageCaptchaProof = c.req.header(IMAGE_CAPTCHA_PROOF_HEADER);
    const data = await deps.authentication.loginWithMobile
      .execute({ phoneNumber, code, capToken, ...(imageCaptchaProof && { imageCaptchaProof }) }, options)
      .catch((error: unknown) => exposeImageCaptchaTicket(c, error));
    setGlobalSessionCookie(c, data, deps.cookieSecure);
    return c.json(resp.ok({ nextStep: "continue" } as const), HttpStatusCodes.OK);
  };

  return { loginMobile, loginPassword };
}
