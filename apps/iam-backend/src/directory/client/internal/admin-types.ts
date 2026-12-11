import type { z } from "zod";
import type {
  AdminClientRecordSchema,
  ClientAdminDetailDtoSchema,
  ClientAdminListDtoSchema,
  ClientCreateDtoSchema,
  ClientPaginationQueryDtoSchema,
  ClientUpdateDtoSchema,
} from "../admin-schema";

export type ClientAdminListDto = z.infer<typeof ClientAdminListDtoSchema>;
export type ClientAdminDetailDto = z.infer<typeof ClientAdminDetailDtoSchema>;
export type AdminClientRecord = z.infer<typeof AdminClientRecordSchema>;
export interface ClientCreateDto extends z.infer<typeof ClientCreateDtoSchema> {}
export interface ClientUpdateDto extends z.infer<typeof ClientUpdateDtoSchema> {}
export interface ClientPaginationQueryDto extends z.infer<typeof ClientPaginationQueryDtoSchema> {}
