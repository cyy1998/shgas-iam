import { z } from "@hono/zod-openapi";
import { CommonErrorCode } from "@iam/contracts-core";
import { CustomSsoSubjectProjectionSchema as WireCustomSsoSubjectProjectionSchema } from "@iam/contracts-core/custom-sso-wire";

export const CustomSsoSubjectProjectionSchema = z
  .readonly(WireCustomSsoSubjectProjectionSchema)
  .openapi("CustomSsoSubjectProjectionV5");

export type { CustomSsoSubjectProjection as CustomSsoSubjectProjectionDto } from "@iam/contracts-core/custom-sso-wire";

export const CustomSsoUnavailableResponseSchema = z
  .object({
    code: z.union([
      z.literal(CommonErrorCode.InternalError),
      z.literal(CommonErrorCode.Maintenance),
      z.literal(CommonErrorCode.SubjectProjectionNotReady),
      z.literal(CommonErrorCode.SubjectAccessUnavailable),
    ]),
    data: z.null(),
    message: z.string(),
  })
  .strict()
  .openapi("CustomSsoUnavailableResponse");
