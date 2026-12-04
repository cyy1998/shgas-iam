import type { z } from "zod";
import type { GenericClientRecordSchema, GenericClientRuntimeDtoSchema } from "./schema";

export type GenericClientRecord = z.infer<typeof GenericClientRecordSchema>;
export type GenericClientRuntimeDto = z.infer<typeof GenericClientRuntimeDtoSchema>;
