import { z } from "zod";

export const PasswordResetResultSchema = z.object({
  passwordReset: z.literal(true),
});

export type PasswordResetResult = z.infer<typeof PasswordResetResultSchema>;
