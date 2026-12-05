import { z } from "@hono/zod-openapi";
import { CommonErrorCode } from "@iam/contracts-core";
import { VALIDATION_FAILURE_MESSAGE } from "../../../http/error-presentation";

export const StandardErrorResponseSchema = z.object({
  code: z.string().openapi({ example: CommonErrorCode.BadRequest }),
  data: z.null(),
  message: z.string().openapi({ example: "请求失败" }),
});

export const ValidationIssueSchema = z
  .object({
    code: z.string(),
    path: z.array(z.union([z.string(), z.number()])),
    message: z.string(),
  })
  .passthrough();

export const ValidationFailureResponseSchema = z.object({
  code: z.literal(CommonErrorCode.ValidationFailed),
  data: z.object({
    requestId: z.string().optional(),
    issues: z.array(ValidationIssueSchema),
  }),
  message: z.literal(VALIDATION_FAILURE_MESSAGE),
});

export const InternalErrorResponseSchema = z.object({
  code: z.literal(CommonErrorCode.InternalError),
  data: z.object({
    requestId: z.string().optional(),
  }),
  message: z.string().openapi({ example: "服务器内部错误，请联系管理员并提供 requestId" }),
});
