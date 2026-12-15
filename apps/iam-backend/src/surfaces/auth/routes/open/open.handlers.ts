import type { HumanVerification } from "@backend/identity/authentication/human-verification";
import type { PublicCredentialOperations } from "@backend/identity/credentials";
import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import { exposeImageCaptchaTicket } from "@backend/surfaces/auth/middlewares/image-captcha-response";
import { IMAGE_CAPTCHA_PROOF_HEADER } from "@iam/contracts-auth";
import type { LoginCredentialKeyDescriptor } from "@iam/contracts-auth/login-credential";
import { type PublicClientStatusDto, PublicClientStatusDtoSchema } from "@iam/contracts-core";
import * as resp from "@iam/contracts-core/http";
import { OK } from "@iam/contracts-core/http";
import type { OpenRouteHandler } from "./open.type";

interface CreateOpenHandlersDeps {
  wechatQrEnabled: boolean;
  loginCredentialKey: LoginCredentialKeyDescriptor;
  publicCredentials: PublicCredentialOperations;
  publicSourceIp: (peerIp?: string, forwardedIp?: string) => string | undefined;
  clientService: { getClientByCode: (code: string) => Promise<PublicClientStatusDto | null> };
  humanVerification: Pick<HumanVerification, "createCapChallenge" | "redeemCapChallenge">;
}

export function createOpenHandlers(deps: CreateOpenHandlersDeps) {
  const capabilities: OpenRouteHandler<"capabilities"> = (c) =>
    c.json(resp.ok({ wechatQrEnabled: deps.wechatQrEnabled }), OK);

  const loginCredentialKey: OpenRouteHandler<"loginCredentialKey"> = (c) =>
    c.json(resp.ok(deps.loginCredentialKey), OK);

  const clientStatus: OpenRouteHandler<"clientStatus"> = async (c) => {
    const { clientCode } = c.req.valid("query");
    const client = await deps.clientService.getClientByCode(clientCode);
    const data = client === null ? null : PublicClientStatusDtoSchema.parse(client);
    return c.json(resp.ok(data), OK);
  };

  const maskedMobile: OpenRouteHandler<"maskedMobile"> = async (c) => {
    const { username } = c.req.valid("param");
    const { capToken } = c.req.valid("query");
    const requestContext = getAuditRequestContext(c, "auth-api");
    const imageCaptchaProof = c.req.header(IMAGE_CAPTCHA_PROOF_HEADER);
    const mobile = await deps.publicCredentials
      .maskedMobile(username, { capToken, imageCaptchaProof }, { requestContext })
      .catch((error: unknown) => exposeImageCaptchaTicket(c, error));
    return c.json(resp.ok({ mobile }), OK);
  };

  const codeSend: OpenRouteHandler<"codeSend"> = async (c) => {
    const input = c.req.valid("json");
    const requestContext = getAuditRequestContext(c, "auth-api");
    requestContext.ip = deps.publicSourceIp(c.env?.peerIp, c.req.header("X-Real-IP")) ?? null;
    const imageCaptchaProof = c.req.header(IMAGE_CAPTCHA_PROOF_HEADER);
    const data = await deps.publicCredentials
      .sendSms({ ...input, imageCaptchaProof }, { requestContext })
      .catch((error: unknown) => exposeImageCaptchaTicket(c, error));
    return c.json(resp.ok(data), OK);
  };

  const passwordReset: OpenRouteHandler<"passwordReset"> = async (c) => {
    const input = c.req.valid("json");
    const requestContext = getAuditRequestContext(c, "auth-api");
    requestContext.ip = deps.publicSourceIp(c.env?.peerIp, c.req.header("X-Real-IP")) ?? null;
    const imageCaptchaProof = c.req.header(IMAGE_CAPTCHA_PROOF_HEADER);
    const data = await deps.publicCredentials
      .resetPassword({ ...input, imageCaptchaProof }, { requestContext })
      .catch((error: unknown) => exposeImageCaptchaTicket(c, error));
    return c.json(resp.ok(data), OK);
  };

  const capChallenge: OpenRouteHandler<"capChallenge"> = async (c) => {
    const { siteKey } = c.req.valid("param");
    return c.json(await deps.humanVerification.createCapChallenge(siteKey), OK);
  };

  const capRedeem: OpenRouteHandler<"capRedeem"> = async (c) => {
    const { siteKey } = c.req.valid("param");
    const action = c.req.header("X-Cap-Action");
    const result = await deps.humanVerification.redeemCapChallenge(siteKey, c.req.valid("json"), action);
    return c.json(result, OK);
  };

  return {
    capabilities,
    capChallenge,
    capRedeem,
    clientStatus,
    codeSend,
    loginCredentialKey,
    passwordReset,
    maskedMobile,
  };
}

export type OpenHandlers = ReturnType<typeof createOpenHandlers>;
