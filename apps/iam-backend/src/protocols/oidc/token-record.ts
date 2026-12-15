import { z } from "zod";
export const refreshMetadataSchema = z.strictObject({
  issuer: z.url(),
  scope: z.string().min(1),
  authTime: z.int().nonnegative(),
  amr: z.array(z.string().min(1)),
});
export type OidcRefreshMetadata = z.infer<typeof refreshMetadataSchema>;
