import type { HumanVerification } from "@backend/identity/authentication/human-verification";
import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import { createRouter } from "@backend/platform/http/core/create-router";
import { commonErrorResponses } from "@backend/platform/http/core/openapi/helpers/common-error-responses";
import jsonContent from "@backend/platform/http/core/openapi/helpers/json-content";
import jsonContentRequired from "@backend/platform/http/core/openapi/helpers/json-content-required";
import createSuccessResponseSchema from "@backend/platform/http/core/openapi/schemas/create-success-schema";
import { StandardErrorResponseSchema } from "@backend/platform/http/core/openapi/schemas/error-response-schema";
import { sensitiveNoStore } from "@backend/platform/http/http";
import { createRoute, z } from "@hono/zod-openapi";
import { ImageCaptchaAnswerSchema, ImageCaptchaChallengeSchema } from "@iam/contracts-auth";
import * as resp from "@iam/contracts-core/http";
import { OK, TOO_MANY_REQUESTS } from "@iam/contracts-core/http";

const ticketInput = z.object({ ticket: z.string().max(160) });
const errors = {
  ...commonErrorResponses,
  [TOO_MANY_REQUESTS]: {
    ...jsonContent(StandardErrorResponseSchema, "图片验证码请求过于频繁"),
    headers: { "Retry-After": { schema: { type: "integer" as const, minimum: 1 } } },
  },
};

const imageChallenge = createRoute({
  middleware: [sensitiveNoStore],
  method: "post",
  path: "/captcha/image/challenge",
  tags: ["Open"],
  request: { body: jsonContentRequired(ticketInput, "人机校验票据") },
  responses: {
    ...errors,
    [OK]: jsonContent(createSuccessResponseSchema(ImageCaptchaChallengeSchema), "图片验证码"),
  },
});

const imageAnswer = createRoute({
  middleware: [sensitiveNoStore],
  method: "post",
  path: "/captcha/image/answer",
  tags: ["Open"],
  request: {
    body: jsonContentRequired(
      ticketInput.extend({
        challengeId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
        answer: z.string().min(1).max(32),
      }),
      "图片验证码答案",
    ),
  },
  responses: {
    ...errors,
    [OK]: jsonContent(createSuccessResponseSchema(ImageCaptchaAnswerSchema), "图片验证码校验结果"),
  },
});

export function createImageCaptchaRoutes(
  humanVerification: Pick<HumanVerification, "createImageChallenge" | "verifyImageAnswer">,
) {
  return createRouter()
    .openapi(imageChallenge, async (c) => {
      const { ticket } = c.req.valid("json");
      const { ip } = getAuditRequestContext(c, "auth-api");
      return c.json(resp.ok(await humanVerification.createImageChallenge(ticket, ip ?? undefined)), OK);
    })
    .openapi(imageAnswer, async (c) => {
      const { ticket, challengeId, answer } = c.req.valid("json");
      const { ip } = getAuditRequestContext(c, "auth-api");
      return c.json(
        resp.ok(await humanVerification.verifyImageAnswer(ticket, challengeId, answer, ip ?? undefined)),
        OK,
      );
    });
}
