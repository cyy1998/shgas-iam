import type { User as SharedUser } from "@backend/directory/domain/user";
import type { CustomAttributeValues } from "@iam/contracts-core/custom-attributes";
import type { z } from "zod";
import type {
  UserAdminCreateDtoSchema,
  UserDetailDtoSchema,
  UserPaginationQueryDtoSchema,
  UserUpdateDtoSchema,
  UserWecomExternalBindingSchema,
} from "./user.schema";

export type { UserCreateDto } from "@backend/directory/domain/user";
export type User = SharedUser & { customAttributes?: CustomAttributeValues };
export type UserDetailDto = z.infer<typeof UserDetailDtoSchema>;
export type UserWecomExternalBinding = z.infer<typeof UserWecomExternalBindingSchema>;
export interface UserPaginationQueryDto extends z.infer<typeof UserPaginationQueryDtoSchema> {}
export interface UserAdminCreateDto extends z.infer<typeof UserAdminCreateDtoSchema> {}
export interface UserUpdateDto extends z.infer<typeof UserUpdateDtoSchema> {}
