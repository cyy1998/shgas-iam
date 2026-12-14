import { z } from "zod";
import { digestSchema } from "./wire";

export const tokenRecordSchema = z
  .object({
    issuer: z.url(),
    version: z.literal(1),
    purpose: z.literal("oidc_access"),
    id: z.uuid(),
    digest: digestSchema,
    clientId: z.string().min(1),
    userSessionId: z.uuid(),
    clientSessionId: z.uuid(),
    userSessionInstance: z.uuid(),
    clientSessionInstance: z.uuid(),
    scope: z.string().min(1),
    issuedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type OidcTokenRecord = z.infer<typeof tokenRecordSchema>;

const amrSchema = z.array(z.string().min(1));
export const refreshMetadataSchema = z
  .strictObject({
    issuer: z.url(),
    scope: z.string().min(1),
    authTime: z.string().regex(/^(?:0|[1-9]\d*)$/u),
    amr: z.string(),
  })
  .transform((value, ctx) => {
    const authTime = Number(value.authTime);
    if (!Number.isSafeInteger(authTime)) {
      ctx.addIssue({ code: "custom", path: ["authTime"], message: "Invalid authTime" });
      return z.NEVER;
    }
    try {
      const parsedAmr = amrSchema.safeParse(JSON.parse(value.amr));
      if (!parsedAmr.success) {
        ctx.addIssue({ code: "custom", path: ["amr"], message: "Invalid amr" });
        return z.NEVER;
      }
      return { issuer: value.issuer, scope: value.scope, authTime, amr: parsedAmr.data };
    } catch {
      ctx.addIssue({ code: "custom", path: ["amr"], message: "Invalid amr" });
      return z.NEVER;
    }
  });

export type OidcRefreshMetadata = z.infer<typeof refreshMetadataSchema>;
