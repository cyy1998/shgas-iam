import type { z } from "zod";
import type { PaginationQuerySchema } from "./schema";

export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;
