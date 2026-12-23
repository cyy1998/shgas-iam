import createApp from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { deriveLoginCredentialKey } from "@backend/surfaces/auth/login-credential-key";
import { createOpenHandlers } from "@backend/surfaces/auth/routes/open/open.handlers";
import { createOpenRoute } from "@backend/surfaces/auth/routes/open/open.index";
import pino from "pino";

function unexpectedCall(): never {
  throw new Error("This request must not use unrelated dependencies");
}

const loginCredentialKey = deriveLoginCredentialKey({
  activeKid: "current",
  privateKeysByKid: { current: "319b4e59ca80d7b4cc35955b63da4edf1ed51772ec8f33c0a4f769dda7b9fc65" },
});

export function createOpenTestApp(overrides: Partial<Parameters<typeof createOpenHandlers>[0]> = {}) {
  const handlers = createOpenHandlers({
    wechatQrEnabled: false,
    loginCredentialKey,
    clientService: { getClientByCode: unexpectedCall },
    publicCredentials: { sendSms: unexpectedCall, maskedMobile: unexpectedCall, resetPassword: unexpectedCall },
    publicSourceIp: unexpectedCall,
    humanVerification: { createCapChallenge: unexpectedCall, redeemCapChallenge: unexpectedCall },
    ...overrides,
  });
  const router = createRouter().route("/", createOpenRoute(handlers));
  return createApp(
    { openapi: true, tiers: [{ name: "auth", title: "Auth", basePath: "/auth", router }] },
    { logger: pino({ enabled: false }) },
  );
}
