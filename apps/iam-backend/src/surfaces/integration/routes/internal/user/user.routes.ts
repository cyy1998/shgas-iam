import { UserNameWriteSchema, UsernameWriteSchema } from "@backend/directory/domain/user";
import { UserDocumentFilterValidationError } from "@backend/documents/core/user/query";
import { commonErrorResponses } from "@backend/platform/http/core/openapi/helpers/common-error-responses";
import jsonContent from "@backend/platform/http/core/openapi/helpers/json-content";
import jsonContentRequired from "@backend/platform/http/core/openapi/helpers/json-content-required";
import createSuccessResponseSchema from "@backend/platform/http/core/openapi/schemas/create-success-schema";
import {
  StandardErrorResponseSchema,
  ValidationFailureResponseSchema,
} from "@backend/platform/http/core/openapi/schemas/error-response-schema";
import { createRoute, z } from "@hono/zod-openapi";
import { UserDocumentSchema } from "@iam/contracts-core";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import { UserDocumentSearchResultSchema } from "@iam/contracts-directory";
import { validateDirectorySearchBody } from "../_directory-search-body";
import { internalClientSecurity } from "../authz";
import { UserDocumentSearchBodySchema } from "./user.schema";

const tags = ["Internal/User"];
const PublicUserDocumentSchema = z.object(UserDocumentSchema.shape).openapi("UserDocument");

export const userInfo = createRoute({
  method: "get",
  path: "/{username}",
  tags,
  security: internalClientSecurity,
  request: {
    params: z.object({
      username: z.string().openapi({ example: "123456" }),
    }),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: jsonContent(StandardErrorResponseSchema, "用户详情暂时不可用"),
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(PublicUserDocumentSchema), "已发布用户文档"),
  },
});

export const usersSearchDsl = createRoute({
  method: "post",
  path: "/search-dsl",
  tags,
  security: internalClientSecurity,
  middleware: validateDirectorySearchBody(() => new UserDocumentFilterValidationError()),
  request: {
    body: jsonContentRequired(
      UserDocumentSearchBodySchema,
      "用户筛选、分页、排序及返回字段；paginate 默认 false，开启时 page 默认 1、pageSize 默认 50",
    ),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      z.union([ValidationFailureResponseSchema, StandardErrorResponseSchema]),
      "查询参数非法、超预算或关闭分页时匹配超过 500 项",
    ),
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: jsonContent(StandardErrorResponseSchema, "用户文档损坏、查询失败或超时"),
    [HttpStatusCodes.OK]: jsonContent(
      createSuccessResponseSchema(UserDocumentSearchResultSchema),
      "用户文档搜索结果；分页时本页与精确 total 同快照，非分页时 page/pageSize 为空",
    ),
  },
});

export const contactRegister = createRoute({
  method: "post",
  path: "/purveyor/contacts",
  tags,
  security: internalClientSecurity,
  request: {
    body: jsonContentRequired(
      z.object({
        username: UsernameWriteSchema.clone().openapi({ example: "身份证号" }),
        orgCode: z.string().openapi({ example: "供应商统一社会信用代码" }),
        mobile: z.string().openapi({ example: "12345678" }),
        name: UserNameWriteSchema.clone().openapi({ example: "1234" }),
      }),
      "用户创建参数",
    ),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(z.boolean()), "联系人注册结果"),
  },
});
