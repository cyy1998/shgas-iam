import { getRequestLogContext, getRequestLogger } from "@backend/platform/http/core/request-context";
import { buildApiErrorLogFields, getApiErrorLogLevel } from "@backend/platform/http/http";
import { isApiRuntimeError } from "@backend/platform/runtime/errors";
import { getLoggerSourceApp, LoggerSourceApp, SystemLogEvent } from "@backend/platform/runtime/logger";
import { CommonErrorCode } from "@iam/contracts-core";
import type { TRPCError, TRPCProcedureType } from "@trpc/server";
import type { Context } from "hono";
import { mapTRPCErrorCodeToStatus } from "./trpc";

export function logTrpcRequestError(
  c: Context,
  error: TRPCError,
  path: string | undefined,
  type: TRPCProcedureType | "unknown",
) {
  const logger = getRequestLogger(c);
  if (!logger) return;

  const apiRuntimeCause = isApiRuntimeError(error.cause) ? error.cause : null;
  const event = apiRuntimeCause ? SystemLogEvent.ApiErrorHandled : SystemLogEvent.ApiErrorUnhandled;
  const statusCode = apiRuntimeCause?.httpStatus ?? mapTRPCErrorCodeToStatus(error.code);
  const context = getRequestLogContext(c);
  const fields = buildApiErrorLogFields({
    event,
    surface: "trpc",
    sourceApp: getLoggerSourceApp(logger, LoggerSourceApp.AdminApi),
    ...context,
    statusCode,
    errorCode: apiRuntimeCause?.code ?? CommonErrorCode.InternalError,
    errorName: apiRuntimeCause?.name ?? error.name,
    errorMessage: apiRuntimeCause?.message ?? error.message,
    err: apiRuntimeCause ?? error.cause ?? error,
    procedurePath: path,
    procedureType: type === "unknown" ? undefined : type,
  });

  logger[getApiErrorLogLevel({ event, statusCode, ...context })](
    fields,
    apiRuntimeCause ? "handled tRPC request error" : "unhandled tRPC request error",
  );
}
