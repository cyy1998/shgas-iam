import { z } from "zod";

const maxRepairStaleSeconds = 86_400;

export const repairStaleSecondsEnvOptions = { default: 300, min: 1, max: maxRepairStaleSeconds };
export const repairStaleSecondsSchema = z.number().int().positive().max(maxRepairStaleSeconds);
export const MAX_DOCUMENT_REPAIR_DEADLINE_MS = 300_000;
