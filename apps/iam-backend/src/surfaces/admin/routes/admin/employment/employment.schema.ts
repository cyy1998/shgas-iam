import {
  EmploymentDetailDtoSchema,
  EmploymentDtoSchema,
} from "@backend/surfaces/admin/services/employment/employment.schema";
import { employmentStatusToString } from "@iam/contracts-core";
import { AdminEmploymentAllowedActionsSchema } from "@iam/contracts-directory";
import { z } from "zod";

export const EmploymentVoSchema = EmploymentDtoSchema.extend({
  statusText: z.string(),
});

export function toEmploymentVo(input: unknown) {
  const parsed = EmploymentDtoSchema.parse(input);
  return EmploymentVoSchema.parse({
    ...parsed,
    statusText: employmentStatusToString[parsed.status],
  });
}

export const EmploymentDetailVoSchema = EmploymentDetailDtoSchema.extend({
  allowedActions: AdminEmploymentAllowedActionsSchema,
  statusText: z.string(),

  roles: z.array(z.string()),
});

export function toEmploymentDetailVo(input: unknown, allowedActions: unknown) {
  const parsed = EmploymentDetailDtoSchema.parse(input);
  return EmploymentDetailVoSchema.parse({
    ...parsed,
    allowedActions,

    roles: parsed.roles ?? [],
    statusText: employmentStatusToString[parsed.status],
  });
}
