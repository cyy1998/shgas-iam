import { Buffer } from "node:buffer";
import type { WechatClient } from "../integrations/wechat.client";
import type { RegisteredWechatQrMember, WechatQrState } from "./wechat-qr.state";
import type { WechatExternalIdentity } from "./wechat-qr-identity.type";

export function createWechatQrDesktopStartUseCase({
  mobileOrigin,
  state,
}: {
  mobileOrigin: string;
  state: Pick<WechatQrState, "start">;
}) {
  return {
    async startDesktop(input: {
      browser: Parameters<WechatQrState["start"]>[0];
      expiresAt: number;
      clientCode: string;
      clientName: string;
      device: string;
    }) {
      const applicationName = input.clientName.trim() ? input.clientName : input.clientCode;
      const request = await state.start(input.browser, input.expiresAt, { applicationName, device: input.device });
      if (!request) return null;
      return { ...request, mobileUrl: `${mobileOrigin}/sso/wechat-qr/mobile/${request.requestId}` };
    },
  };
}

export type WechatQrDesktopStartUseCase = ReturnType<typeof createWechatQrDesktopStartUseCase>;

export function createWechatQrMobileUseCase({
  config,
  state,
  directory,
  wechat,
}: {
  config: { corpId: string; agentId: string; callbackUrl: string; oauthAuthorizeUrl?: string };
  state: Pick<
    WechatQrState,
    "startAuthorization" | "consumeAuthorization" | "prepareConfirmation" | "readConfirmation" | "decide"
  >;
  directory: {
    findRegisteredMember: (wxId: string) => Promise<RegisteredWechatQrMember | null>;
    findRegisteredExternalIdentity: (identity: WechatExternalIdentity) => Promise<RegisteredWechatQrMember | null>;
  };
  wechat: Pick<WechatClient, "getQrIdentity">;
}) {
  return {
    publicOrigin: new URL(config.callbackUrl).origin,
    async startMobile(requestId: string) {
      const authorization = await state.startAuthorization(requestId);
      if (!authorization) return null;
      const target = new URL(config.oauthAuthorizeUrl ?? "https://open.weixin.qq.com/connect/oauth2/authorize");
      target.search = new URLSearchParams({
        appid: config.corpId,
        redirect_uri: config.callbackUrl,
        response_type: "code",
        scope: "snsapi_base",
        state: authorization.state,
        agentid: config.agentId,
      }).toString();
      target.hash = "wechat_redirect";
      return { ...authorization, target: target.href };
    },
    async finishMobile(input: { state: string; proof: string; code: string }) {
      const requestId = await state.consumeAuthorization(input.state, input.proof);
      if (!requestId) return null;
      // Denial still consumes the matching OAuth state. Another phone may continue the QR request.
      if (input.code.length === 0 || Buffer.byteLength(input.code, "utf8") > 512) return null;
      const identity = await wechat.getQrIdentity(input.code);
      if (identity.kind === "external" && identity.corpId !== config.corpId) return null;
      return await state.prepareConfirmation(requestId, identity);
    },
    readConfirmation: state.readConfirmation,
    async decideMobile(input: { flowId: string; proof: string; action: "confirm" | "cancel" }) {
      const confirmation = await state.readConfirmation(input.flowId, input.proof);
      if (!confirmation) return false;
      if (input.action === "cancel") {
        return await state.decide(input.flowId, input.proof, confirmation.requestId, { status: "restart" });
      }
      const identity = confirmation.identity;
      if (identity.kind === "external" && identity.corpId !== config.corpId) return false;
      const member =
        identity.kind === "member"
          ? await directory.findRegisteredMember(identity.wxId)
          : await directory.findRegisteredExternalIdentity(identity);
      return await state.decide(
        input.flowId,
        input.proof,
        confirmation.requestId,
        member ? { status: "confirmed", member } : { status: "binding_required" },
      );
    },
  };
}

export type WechatQrMobileUseCase = ReturnType<typeof createWechatQrMobileUseCase>;
