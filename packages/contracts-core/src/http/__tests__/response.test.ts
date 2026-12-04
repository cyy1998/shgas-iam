import { expect, test } from "bun:test";
import { CommonErrorCode } from "@iam/contracts-core";
import * as resp from "../response";

test("ok without data returns a success envelope with null data", () => {
  expect(resp.ok()).toEqual({
    code: 200,
    data: null,
    message: "success",
  });
});

test("ok preserves success data", () => {
  expect(resp.ok({ id: "u-1" })).toEqual({
    code: 200,
    data: {
      id: "u-1",
    },
    message: "success",
  });
});

test("fail preserves existing two-argument behavior", () => {
  expect(resp.fail(CommonErrorCode.BadRequest, "请求失败")).toEqual({
    code: CommonErrorCode.BadRequest,
    data: null,
    message: "请求失败",
  });
});

test("fail supports diagnostic data", () => {
  expect(
    resp.fail(CommonErrorCode.ValidationFailed, "请求参数不合法", {
      requestId: "req-1",
      issues: [],
    }),
  ).toEqual({
    code: CommonErrorCode.ValidationFailed,
    data: {
      requestId: "req-1",
      issues: [],
    },
    message: "请求参数不合法",
  });
});
