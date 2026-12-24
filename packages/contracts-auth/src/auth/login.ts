import { z } from "zod";

export const LoginResultSchema = z.object({
  nextStep: z.enum(["continue", "suggest_mobile_binding"]),
});
export type LoginResult = z.infer<typeof LoginResultSchema>;

export const MobileLoginResultSchema = LoginResultSchema.extend({ nextStep: z.literal("continue") });
