import { readRpcErrorData, readTrpcErrorData } from "@admin/lib/rpc-error";
import { TRPCClientError } from "@trpc/client";
import { expect, it } from "vitest";

it("reads only service code and HTTP status from tRPC errors", () => {
  const data = { serviceCode: "SERVICE_UNAVAILABLE", httpStatus: 503, detail: "private provider details" };
  const error = new TRPCClientError("Request failed", {
    result: { error: { message: "Request failed", code: -32000, data } },
  });
  const expected = { serviceCode: "SERVICE_UNAVAILABLE", httpStatus: 503 };

  expect(readRpcErrorData(error)).toStrictEqual(expected);
  expect(readTrpcErrorData(error)).toStrictEqual(expected);
});

it("accepts structured test errors only through the structural reader", () => {
  const data = { serviceCode: "NOT_FOUND", httpStatus: 404 };
  const error = { data };

  expect(readRpcErrorData(error)).toStrictEqual(data);
  expect(readTrpcErrorData(error)).toBeUndefined();
});

it.each([
  null,
  new Error("Request failed"),
  new TRPCClientError("Failed to fetch"),
  { data: 503 },
  { data: null },
  { data: [] },
])("returns undefined for an error without structured data (%s)", (error) => {
  expect(readRpcErrorData(error)).toBeUndefined();
  expect(readTrpcErrorData(error)).toBeUndefined();
});

it("keeps structured data when fields are missing or have the wrong type", () => {
  expect(readRpcErrorData({ data: {} })).toStrictEqual({});
  expect(readRpcErrorData({ data: { serviceCode: 404, httpStatus: 404 } })).toStrictEqual({ httpStatus: 404 });
  expect(readRpcErrorData({ data: { serviceCode: "NOT_FOUND", httpStatus: "404" } })).toStrictEqual({
    serviceCode: "NOT_FOUND",
  });
});
