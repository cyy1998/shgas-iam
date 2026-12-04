import { z } from "zod";

export const SMS_CODE_LENGTH = 6;
export const SMS_CODE_PATTERN = `[0-9]{${SMS_CODE_LENGTH}}`;
export const SMS_CODE_REGEX = new RegExp(`^${SMS_CODE_PATTERN}$`, "u");

export const SmsSendResultSchema = z.object({ retryAfterSeconds: z.int().nonnegative() });

export const PublicSmsUsageSchema = z.enum(["login", "password_reset"]);
export type PublicSmsUsage = z.infer<typeof PublicSmsUsageSchema>;
