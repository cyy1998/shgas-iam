import type { z } from "zod";
import type { AuditLogPaginationQueryDtoSchema } from "./audit.schema";

export type AuditLogPaginationQueryDto = z.infer<typeof AuditLogPaginationQueryDtoSchema>;
