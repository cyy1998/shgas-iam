import type { PaginationQuerySchema } from "@backend/directory/admin/pagination";
import type { z } from "zod";

export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;
