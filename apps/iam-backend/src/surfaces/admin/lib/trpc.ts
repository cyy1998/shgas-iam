import type { AdminAuthorizationPolicy, HrAdministrationScope } from "@backend/directory/authorization/admin";
import { getInternalErrorMessage, VALIDATION_FAILURE_MESSAGE } from "@backend/platform/http/http";
import type { AdminAuditContext } from "@backend/platform/runtime/audit";
import { isApiRuntimeError } from "@backend/platform/runtime/errors";
import type { AdminAuthenticatedActor } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { CommonErrorCode } from "@iam/contracts-core";
import {
  BAD_REQUEST,
  CONFLICT,
  FORBIDDEN,
  INTERNAL_SERVER_ERROR,
  NOT_FOUND,
  UNAUTHORIZED,
} from "@iam/contracts-core/http";
import { initTRPC, TRPCError } from "@trpc/server";
import { ZodError } from "zod";

export interface TRPCAppContext {
  readonly requestId?: string;
  readonly actor?: AdminAuthenticatedActor;
  readonly auditContext?: AdminAuditContext;
  readonly authorizationPolicy?: AdminAuthorizationPolicy;
  readonly memoizeHrScope?: (
    loadScope: () => Promise<HrAdministrationScope | null>,
  ) => Promise<HrAdministrationScope | null>;
}

const t = initTRPC.context<TRPCAppContext>().create({
  errorFormatter({ shape, error, ctx }) {
    const requestId = ctx?.requestId;
    const apiRuntimeErrorData = getApiRuntimeErrorFormatterData(error.cause);
    if (apiRuntimeErrorData) {
      if (apiRuntimeErrorData.serviceCode === CommonErrorCode.InternalError) {
        return createSafeErrorShape({
          shape,
          serviceCode: CommonErrorCode.InternalError,
          serviceMessage: getInternalErrorMessage(requestId),
          requestId,
        });
      }
      return {
        ...shape,
        data: {
          ...shape.data,
          ...apiRuntimeErrorData,
        },
      };
    }
    if (error.code === "BAD_REQUEST" && error.cause instanceof ZodError) {
      return createSafeErrorShape({
        shape,
        serviceCode: CommonErrorCode.ValidationFailed,
        serviceMessage: VALIDATION_FAILURE_MESSAGE,
        requestId,
      });
    }
    if (error.code === "INTERNAL_SERVER_ERROR") {
      return createSafeErrorShape({
        shape,
        serviceCode: CommonErrorCode.InternalError,
        serviceMessage: getInternalErrorMessage(requestId),
        requestId,
      });
    }
    return shape;
  },
});

export const router = t.router;
export const publicProcedure = t.procedure;

function createSafeErrorShape(input: {
  shape: {
    code: number;
    message: string;
    data: {
      code: string;
      httpStatus: number;
      path?: string;
    };
  };
  serviceCode: CommonErrorCode;
  serviceMessage: string;
  requestId: string | undefined;
}) {
  return {
    ...input.shape,
    message: input.serviceMessage,
    data: {
      code: input.shape.data.code,
      httpStatus: input.shape.data.httpStatus,
      path: input.shape.data.path,
      serviceCode: input.serviceCode,
      serviceMessage: input.serviceMessage,
      ...(input.requestId ? { requestId: input.requestId } : {}),
    },
  };
}

const trpcStatusPairs = [
  ["BAD_REQUEST", BAD_REQUEST],
  ["UNAUTHORIZED", UNAUTHORIZED],
  ["FORBIDDEN", FORBIDDEN],
  ["NOT_FOUND", NOT_FOUND],
  ["CONFLICT", CONFLICT],
] as const satisfies ReadonlyArray<readonly [TRPCError["code"], number]>;

function mapHttpStatusToTRPCCode(status: number): TRPCError["code"] {
  return trpcStatusPairs.find(([, httpStatus]) => httpStatus === status)?.[0] ?? "INTERNAL_SERVER_ERROR";
}

export function mapTRPCErrorCodeToStatus(code: TRPCError["code"]) {
  return trpcStatusPairs.find(([trpcCode]) => trpcCode === code)?.[1] ?? INTERNAL_SERVER_ERROR;
}

export function getApiRuntimeErrorFormatterData(err: unknown) {
  if (!isApiRuntimeError(err)) return null;

  return {
    serviceCode: err.code,
    serviceMessage: err.message,
    httpStatus: err.httpStatus,
  };
}

export function mapCustomErrorToTRPCError(err: unknown): never {
  if (isApiRuntimeError(err)) {
    throw new TRPCError({
      code: mapHttpStatusToTRPCCode(err.httpStatus),
      message: err.message,
      cause: err,
    });
  }
  throw err;
}
