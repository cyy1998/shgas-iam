import { OrganizationResponsibilityTypeSchema } from "@iam/contracts-core";
import { z } from "zod";

export const OrganizationResponsibilityTypeViewSchema = z.strictObject(OrganizationResponsibilityTypeSchema.shape);
