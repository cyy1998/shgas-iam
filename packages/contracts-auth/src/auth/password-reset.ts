import { z } from "zod";

export const PasswordResetResultSchema = z.object({
  passwordReset: z.literal(true),
  sessionRevocation: z.enum(["complete", "incomplete"]),
  revocationAudit: z.enum(["recorded", "failed", "failed_after_effect"]),
});

export type PasswordResetResult = z.infer<typeof PasswordResetResultSchema>;
