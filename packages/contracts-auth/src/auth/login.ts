import { z } from "zod";

export const LoginResultSchema = z.object({
  token: z.string().meta({ example: "ed5776f0-5d5d-44a7-b44b-9505f5799a12" }),
  isMobileSet: z.boolean(),
  nextStep: z.enum(["continue", "suggest_mobile_binding"]),
});
export type LoginResult = z.infer<typeof LoginResultSchema>;

export const MobileLoginResultSchema = LoginResultSchema.extend({ nextStep: z.literal("continue") });
