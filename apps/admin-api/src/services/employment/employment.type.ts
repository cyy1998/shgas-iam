import type { z } from "@hono/zod-openapi";
import type { EmploymentStatus } from "@iam/contracts-core";
import type {
  EmploymentAdminCreateDtoSchema,
  EmploymentAdminPaginationQueryDtoSchema,
  EmploymentUpdateDtoSchema,
} from "./employment.schema";

export type EmploymentAdminPaginationQueryDto = z.infer<typeof EmploymentAdminPaginationQueryDtoSchema>;
export type EmploymentAdminCreateDto = z.infer<typeof EmploymentAdminCreateDtoSchema>;
export type EmploymentUpdateDto = z.infer<typeof EmploymentUpdateDtoSchema>;
export type { Employment, EmploymentDetail } from "@admin-api/services/employment/contracts";

export interface AdminEmploymentRecordCreate {
  userId: number;
  posId: number;
  orgId: number;
  isPrimary: boolean;
  startTime: string | null;
  endTime: string | null;
  description: string | null;
  status: EmploymentStatus;
}

export type AdminEmploymentRecordUpdate = {
  isPrimary?: boolean;
  startTime?: string | null;
  endTime?: string | null;
  description?: string | null;
  status?: EmploymentStatus;
};

export interface AdminEmploymentReadScope {
  organizationIds: readonly number[];
}
