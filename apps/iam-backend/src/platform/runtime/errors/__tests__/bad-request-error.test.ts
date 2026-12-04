import { expect, test } from "bun:test";
import { BadRequestError, isApiRuntimeError } from "@backend/platform/runtime/errors";
import { CommonErrorCode } from "@iam/contracts-core";
import { BAD_REQUEST } from "@iam/contracts-core/http";

test("accepts own and structural business errors with a caller-readable HTTP status", () => {
  for (const error of [
    new BadRequestError("非法请求"),
    Object.assign(new Error("非法请求"), { code: CommonErrorCode.BadRequest, httpStatus: BAD_REQUEST }),
  ]) {
    expect(isApiRuntimeError(error)).toBe(true);
    expect(error).toMatchObject({ code: CommonErrorCode.BadRequest, httpStatus: BAD_REQUEST, message: "非法请求" });
  }
});

test("rejects ordinary errors, plain payloads and invalid HTTP statuses", () => {
  expect(isApiRuntimeError(new Error("internal failure"))).toBe(false);
  expect(isApiRuntimeError({ name: "Error", message: "invalid", code: "example", httpStatus: 400 })).toBe(false);
  for (const httpStatus of [399, 400.5, 600]) {
    expect(isApiRuntimeError(Object.assign(new Error("invalid"), { code: "example", httpStatus }))).toBe(false);
  }
});
