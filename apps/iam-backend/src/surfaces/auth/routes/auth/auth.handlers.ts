import type {
  LoginCredentialParser,
  LoginWithMobileUseCase,
  LoginWithPasswordUseCase,
} from "@backend/identity/authentication/login";
import type { UserSessionBinding } from "@backend/identity/session-kernel/core";
import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import { buildGlobalSessionCookieOptions, GLOBAL_SESSION_COOKIE_NAME } from "@backend/platform/http/http";
import { exposeImageCaptchaTicket } from "@backend/surfaces/auth/middlewares/image-captcha-response";
import { IMAGE_CAPTCHA_PROOF_HEADER } from "@iam/contracts-auth";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { AuthRouteHandler } from "./auth.type";

export interface CreateAuthHandlersDeps {
  prepareOidcLogin(c: Context, handle: string): Promise<UserSessionBinding>;
  authentication: {
    loginWithMobile: Pick<LoginWithMobileUseCase, "execute">;
    loginWithPassword: Pick<LoginWithPasswordUseCase, "execute">;
  };
  loginCredentialParser: Pick<LoginCredentialParser, "parseLoginPasswordCredential">;
  config: {
    readSessionTtls: () => Promise<{ userSessionTtlSeconds: number }>;
    cookieSecure: boolean;
  };
}

export function createRootAuthHandlers(deps: CreateAuthHandlersDeps) {
  async function loginOptions(c: Context, oidcReturn?: string) {
    const existingSessionToken = getCookie(c, GLOBAL_SESSION_COOKIE_NAME);
    return {
      requestContext: getAuditRequestContext(c, "auth-api"),
      ...(existingSessionToken ? { existingSessionToken } : {}),
      ...(oidcReturn ? { bindSession: await deps.prepareOidcLogin(c, oidcReturn) } : {}),
    };
  }
  const loginPassword: AuthRouteHandler<"loginPassword"> = async (c) => {
    const { credential, capToken, oidcReturn } = c.req.valid("json");
    const options = await loginOptions(c, oidcReturn);
    const { username, password } = await deps.loginCredentialParser.parseLoginPasswordCredential(credential);
    const imageCaptchaProof = c.req.header(IMAGE_CAPTCHA_PROOF_HEADER);
    const data = await deps.authentication.loginWithPassword
      .execute({ capToken, password, username, ...(imageCaptchaProof && { imageCaptchaProof }) }, options)
      .catch((error: unknown) => exposeImageCaptchaTicket(c, error));
    setCookie(
      c,
      GLOBAL_SESSION_COOKIE_NAME,
      data.token,
      buildGlobalSessionCookieOptions(
        data.remainingSeconds ?? (await deps.config.readSessionTtls()).userSessionTtlSeconds,
        deps.config.cookieSecure,
      ),
    );
    return c.json(
      resp.ok({ nextStep: data.isMobileSet ? "continue" : "suggest_mobile_binding" } as const),
      HttpStatusCodes.OK,
    );
  };

  const loginMobile: AuthRouteHandler<"loginMobile"> = async (c) => {
    const { code, phoneNumber, capToken, oidcReturn } = c.req.valid("json");
    const imageCaptchaProof = c.req.header(IMAGE_CAPTCHA_PROOF_HEADER);
    const data = await deps.authentication.loginWithMobile
      .execute(
        { capToken, code, phoneNumber, ...(imageCaptchaProof && { imageCaptchaProof }) },
        await loginOptions(c, oidcReturn),
      )
      .catch((error: unknown) => exposeImageCaptchaTicket(c, error));
    setCookie(
      c,
      GLOBAL_SESSION_COOKIE_NAME,
      data.token,
      buildGlobalSessionCookieOptions(
        data.remainingSeconds ?? (await deps.config.readSessionTtls()).userSessionTtlSeconds,
        deps.config.cookieSecure,
      ),
    );
    return c.json(resp.ok({ nextStep: "continue" } as const), HttpStatusCodes.OK);
  };

  return { loginMobile, loginPassword };
}
