import { getLoggerSourceApp, SystemLogEvent } from "@backend/platform/runtime/logger";
import type { Hook } from "@hono/zod-openapi";
import { CommonErrorCode } from "@iam/contracts-core";
import * as resp from "@iam/contracts-core/http";
import { UNPROCESSABLE_ENTITY } from "@iam/contracts-core/http";
import { VALIDATION_FAILURE_MESSAGE } from "../../http/error-presentation";
import { buildApiErrorLogFields, summarizeValidationIssues } from "../../http/request-log";
import { getRequestLogContext, getRequestLogger } from "../request-context";

const defaultHook: Hook<any, any, any, any> = (result, c) => {
  if (!result.success) {
    const logger = getRequestLogger(c);
    const context = getRequestLogContext(c);
    logger?.info(
      buildApiErrorLogFields({
        event: SystemLogEvent.ApiErrorHandled,
        surface: "rest",
        sourceApp: getLoggerSourceApp(logger),
        ...context,
        statusCode: UNPROCESSABLE_ENTITY,
        errorCode: CommonErrorCode.ValidationFailed,
        errorName: "ValidationError",
        errorMessage: VALIDATION_FAILURE_MESSAGE,
        ...summarizeValidationIssues(result.error.issues),
      }),
      "handled request error",
    );

    return c.json(
      resp.fail(CommonErrorCode.ValidationFailed, VALIDATION_FAILURE_MESSAGE, {
        requestId: context.requestId,
        issues: result.error.issues,
      }),
      UNPROCESSABLE_ENTITY,
    );
  }
};

export default defaultHook;
