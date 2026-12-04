import { CommonErrorCode } from "@iam/contracts-core";
import * as resp from "@iam/contracts-core/http";
import { NOT_FOUND } from "@iam/contracts-core/http";
import type { NotFoundHandler } from "hono";

const notFound: NotFoundHandler = (c) => {
  return c.json(resp.fail(CommonErrorCode.NotFound, `未找到 - ${c.req.method}:${c.req.path}`), NOT_FOUND);
};

export default notFound;
