import { TRPCClientError } from "@trpc/client";

export type RpcErrorData = {
  serviceCode?: string;
  httpStatus?: number;
};

export function readRpcErrorData(error: unknown): RpcErrorData | undefined {
  if (typeof error !== "object" || error === null || !("data" in error)) return;
  const { data } = error;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return;

  const serviceCode = "serviceCode" in data ? data.serviceCode : undefined;
  const httpStatus = "httpStatus" in data ? data.httpStatus : undefined;
  const result: RpcErrorData = {};
  if (typeof serviceCode === "string") result.serviceCode = serviceCode;
  if (typeof httpStatus === "number") result.httpStatus = httpStatus;
  return result;
}

export function readTrpcErrorData(error: unknown): RpcErrorData | undefined {
  return error instanceof TRPCClientError ? readRpcErrorData(error) : undefined;
}
