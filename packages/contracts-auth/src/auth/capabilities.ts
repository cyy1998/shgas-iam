import { z } from "zod";

export const AuthCapabilitiesSchema = z.object({ wechatQrEnabled: z.boolean() });
export type AuthCapabilities = z.infer<typeof AuthCapabilitiesSchema>;
