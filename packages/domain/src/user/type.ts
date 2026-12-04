import type { z } from "zod";
import type {
  OidcAccountDtoSchema,
  PublishedUserLoginProfileSchema,
  UserCreateDtoSchema,
  UserDtoSchema,
  UserSchema,
} from "./schema";

export type User = z.infer<typeof UserSchema>;
export type PublishedUserLoginProfile = z.infer<typeof PublishedUserLoginProfileSchema>;
export type UserDto = z.infer<typeof UserDtoSchema>;
export type UserCreateDto = z.infer<typeof UserCreateDtoSchema>;
export type OidcAccountDto = z.infer<typeof OidcAccountDtoSchema>;
