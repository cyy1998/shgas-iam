import { isApiRuntimeError } from "@backend/platform/runtime/errors";
import { getLoggerSourceApp, SystemLogEvent } from "@backend/platform/runtime/logger";
import { CommonErrorCode } from "@iam/contracts-core";
import * as resp from "@iam/contracts-core/http";
import { INTERNAL_SERVER_ERROR } from "@iam/contracts-core/http";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { HTTPResponseError } from "hono/types";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Logger } from "pino";
import { getRequestId } from "../core/request-context";
import { getInternalErrorMessage } from "../http/internal-error-presentation";
import { buildApiErrorLogFields, getApiErrorLogLevel, getTraceIdFromHeaders } from "../http/request-log";

type ErrorLogger = Pick<Logger, "info" | "warn" | "error"> & {
  bindings?: () => Record<string, unknown>;
};

function getErrorSourceLocation(err: Error): string {
  const stackLine = err.stack
    ?.split("\n")
    .slice(1)
    .find((line) => line.trim().startsWith("at "));
  const location = stackLine?.match(/\(?((?:file:\/\/)?(?:\/|[A-Z]:[\\/]).*?:\d+:\d+)\)?$/i)?.[1];

  return location?.replace(/^file:\/\//, "") ?? "unknown source";
}

function getRequestLogger(c: Context): ErrorLogger | undefined {
  try {
    return c.get("logger" as never) as ErrorLogger | undefined;
  } catch {
    return undefined;
  }
}

function getHeader(c: Context, name: string): string | undefined {
  return c.req.header(name) ?? c.req.header(name.toLowerCase());
}

function getRoutePath(c: Context) {
  const request = c.req as typeof c.req & { routePath?: string };
  return request.routePath ?? c.req.path;
}

function buildRestErrorContext(c: Context, logger: ErrorLogger, redactedPath?: string) {
  return {
    surface: "rest" as const,
    sourceApp: getLoggerSourceApp(logger),
    requestId: getRequestId(c),
    traceId: getTraceIdFromHeaders((name) => getHeader(c, name)),
    method: c.req.method,
    path: redactedPath ?? c.req.path,
    route: redactedPath ?? getRoutePath(c),
  };
}

function logApiError(logger: ErrorLogger, fields: Parameters<typeof buildApiErrorLogFields>[0], msg: string) {
  logger[getApiErrorLogLevel(fields)](buildApiErrorLogFields(fields), msg);
}

function createRequestIdData(requestId: string | undefined) {
  return requestId ? { requestId } : {};
}

function setRetryAfterHeader(err: { retryAfterSeconds?: number }, c: Context) {
  if (Number.isSafeInteger(err.retryAfterSeconds) && (err.retryAfterSeconds ?? 0) > 0)
    c.header("Retry-After", String(err.retryAfterSeconds));
}

export type RedactLogPath = (path: string, method: string) => string | undefined;
export type DescribeHandledError = (error: Error) => Record<string, unknown> | undefined;

export function createErrorHandler(
  appLogger: ErrorLogger,
  redactLogPath?: RedactLogPath,
  describeHandledError?: DescribeHandledError,
) {
  return function errorHandler(err: Error | HTTPResponseError, c: Context) {
    const logger = getRequestLogger(c) ?? appLogger;
    const redactedPath = redactLogPath?.(c.req.path, c.req.method);
    const context = buildRestErrorContext(c, logger, redactedPath);
    const errorMessage = redactedPath !== undefined ? "Request error on redacted route" : err.message;
    const logError = redactedPath === undefined ? err : undefined;
    if (isApiRuntimeError(err)) {
      const diagnostic = describeHandledError?.(err);
      logApiError(
        logger,
        {
          ...context,
          event: SystemLogEvent.ApiErrorHandled,
          statusCode: err.httpStatus,
          errorCode: err.code,
          errorName: err.name,
          errorMessage: diagnostic === undefined ? errorMessage : "Request failed",
          err: logError,
          diagnostic,
        },
        "handled request error",
      );
      setRetryAfterHeader(err, c);
      return c.json(resp.fail(err.code, err.message), err.httpStatus as ContentfulStatusCode);
    } else if (err instanceof HTTPException) {
      const requestId = getRequestId(c);
      logApiError(
        logger,
        {
          ...context,
          event: SystemLogEvent.ApiErrorHandled,
          statusCode: err.status,
          errorCode: CommonErrorCode.InternalError,
          errorName: err.name === "Error" ? "HTTPException" : err.name,
          errorMessage,
          err: logError,
        },
        "handled request error",
      );
      return c.json(resp.fail(CommonErrorCode.InternalError, err.message, createRequestIdData(requestId)), err.status);
    } else {
      const requestId = getRequestId(c);
      logApiError(
        logger,
        {
          ...context,
          event: SystemLogEvent.ApiErrorUnhandled,
          statusCode: INTERNAL_SERVER_ERROR,
          errorCode: CommonErrorCode.InternalError,
          source: getErrorSourceLocation(err),
          errorName: err.name,
          errorMessage,
          err: logError,
        },
        "unhandled request error",
      );
      return c.json(
        resp.fail(CommonErrorCode.InternalError, getInternalErrorMessage(requestId), createRequestIdData(requestId)),
        INTERNAL_SERVER_ERROR,
      );
    }
  };
}
