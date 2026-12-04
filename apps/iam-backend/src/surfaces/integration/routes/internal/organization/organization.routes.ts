import { OrganizationCreateDtoSchema, OrganizationUpdateDtoSchema } from "@backend/directory/domain/organization";
import {
  OrganizationDocumentFilterValidationError,
  OrganizationDocumentSchema,
} from "@backend/documents/core/organization";
import { commonErrorResponses } from "@backend/platform/http/core/openapi/helpers/common-error-responses";
import jsonContent from "@backend/platform/http/core/openapi/helpers/json-content";
import jsonContentRequired from "@backend/platform/http/core/openapi/helpers/json-content-required";
import createSuccessResponseSchema from "@backend/platform/http/core/openapi/schemas/create-success-schema";
import {
  StandardErrorResponseSchema,
  ValidationFailureResponseSchema,
} from "@backend/platform/http/core/openapi/schemas/error-response-schema";
import { createRoute, z } from "@hono/zod-openapi";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import { OrganizationDocumentSearchResultSchema } from "@iam/contracts-directory";
import { validateDirectorySearchBody } from "../_directory-search-body";
import { internalClientSecurity } from "../authz";
import { OrganizationDocumentSearchBodySchema } from "./organization.schema";

const tags = ["Internal/Organization"];
// Add transport metadata without depending on when the shared Zod schema was created.
const OrganizationDocumentResponseSchema = z.object(OrganizationDocumentSchema.shape).openapi("OrganizationDocument");

export const organizationsSearchDsl = createRoute({
  method: "post",
  path: "/search-dsl",
  tags,
  security: internalClientSecurity,
  middleware: validateDirectorySearchBody(() => new OrganizationDocumentFilterValidationError()),
  request: { body: jsonContentRequired(OrganizationDocumentSearchBodySchema, "组织筛选、分页、排序及返回字段") },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.UNPROCESSABLE_ENTITY]: jsonContent(
      z.union([ValidationFailureResponseSchema, StandardErrorResponseSchema]),
      "查询参数非法、超预算或非分页匹配超过 500 项",
    ),
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: jsonContent(StandardErrorResponseSchema, "组织文档损坏、查询失败或超时"),
    [HttpStatusCodes.OK]: jsonContent(
      createSuccessResponseSchema(OrganizationDocumentSearchResultSchema),
      "组织文档搜索结果和精确总数；非分页时 page/pageSize 为 null",
    ),
  },
});

export const organizationGetByCode = createRoute({
  method: "get",
  path: "/{orgCode}",
  tags,
  security: internalClientSecurity,
  request: {
    params: z.object({
      orgCode: z.string(),
    }),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.SERVICE_UNAVAILABLE]: jsonContent(StandardErrorResponseSchema, "组织详情暂时不可用"),
    [HttpStatusCodes.OK]: jsonContent(
      createSuccessResponseSchema(OrganizationDocumentResponseSchema),
      "已发布组织目录文档",
    ),
  },
});

export const organizationUpdate = createRoute({
  method: "put",
  path: "/{orgCode}",
  tags,
  security: internalClientSecurity,
  request: {
    params: z.object({ orgCode: z.string() }),
    body: jsonContentRequired(OrganizationUpdateDtoSchema.clone().openapi("OrganizationUpdateDto"), "组织更新参数"),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(z.boolean()), "组织更新成功"),
  },
});

export const purveyorRegister = createRoute({
  method: "post",
  path: "/purveyors",
  tags,
  security: internalClientSecurity,
  request: {
    body: jsonContentRequired(
      OrganizationCreateDtoSchema.pick({
        orgCode: true,
        orgName: true,
      }).extend({
        parentOrg: z.enum(["GY", "GT"]).default("GY"),
      }),
      "组织创建参数",
    ),
  },
  responses: {
    ...commonErrorResponses,
    [HttpStatusCodes.OK]: jsonContent(createSuccessResponseSchema(z.boolean()), "供应商注册结果"),
  },
});
