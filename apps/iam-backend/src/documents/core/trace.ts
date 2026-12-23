import { z } from "zod";

export const DocumentTraceSchema = z.object({
  requestId: z.string().min(1).max(128).optional(),
  traceId: z.string().min(1).max(128).optional(),
});
