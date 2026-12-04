import type { z } from "zod";
import type { OrganizationResponsibilityTypeViewSchema } from "./schema";

export type OrganizationResponsibilityTypeView = z.infer<typeof OrganizationResponsibilityTypeViewSchema>;
