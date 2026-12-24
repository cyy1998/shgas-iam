import { z } from "zod";
import { AuthErrorCode } from "../enums/api-error-code";
import { SMS_CODE_REGEX, SmsSendResultSchema } from "./sms-code";
import { MOBILE_NUMBER_REGEX, normalizeMobileNumber } from "./validation";

export const WechatQrIdSchema = z.string().regex(/^[0-9a-f]{48}$/u);
export const WechatQrStatusSchema = z.enum(["waiting", "confirmed", "binding_required", "consumed", "restart"]);
export type WechatQrStatus = z.infer<typeof WechatQrStatusSchema>;

export const WechatQrStartResultSchema = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("continue") }),
  z.object({
    decision: z.literal("scan"),
    requestId: WechatQrIdSchema,
    expiresAt: z.number().int(),
    mobileUrl: z.url({ protocol: /^https$/u }),
  }),
]);
export type WechatQrRequest = Extract<z.infer<typeof WechatQrStartResultSchema>, { decision: "scan" }>;

export const WechatQrStartResponseSchema = z.object({ data: WechatQrStartResultSchema });
export const WechatQrCompleteResponseSchema = z.object({
  data: z.object({ decision: z.enum(["continue", "restart", "pending"]) }),
});
export const WechatQrLoginFailureSchema = z.object({
  code: z.literal(AuthErrorCode.LoginFailed),
  message: z.string(),
});
export const WechatQrBindPasswordSchema = z.object({
  credential: z.string().min(1).max(8192),
  capToken: z.string().min(1).max(1024).optional(),
});

export const WechatQrSendSmsSchema = z.object({
  phoneNumber: z.string().overwrite(normalizeMobileNumber).regex(MOBILE_NUMBER_REGEX),
  capToken: z.string().min(1).max(1024).optional(),
});
export const WechatQrBindSmsSchema = WechatQrSendSmsSchema.extend({
  code: z.string().regex(SMS_CODE_REGEX),
});
export const WechatQrSendSmsResponseSchema = z.object({
  data: z.discriminatedUnion("decision", [
    SmsSendResultSchema.extend({ decision: z.literal("sent") }),
    z.object({ decision: z.literal("restart") }),
    z.object({ decision: z.literal("pending") }),
  ]),
});

export const WechatQrEventSchema = z.object({ status: WechatQrStatusSchema });
