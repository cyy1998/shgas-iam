import {
  closeMaintenanceResources,
  runMaintenanceCommandWithLifecycle,
} from "@iam/backend/platform/runtime/maintenance";
import { redisUrlString } from "@iam/backend/platform/runtime/redis/config";
import { CustomAttributeCodeSchema } from "@iam/contracts-core/custom-attributes";
import { createE2eDatabase } from "../runtime/database.ts";
import { createUserDocumentWakeFault } from "./user-document-wake-fault.ts";

const attributeCode = CustomAttributeCodeSchema.parse(process.argv[2]);
const redisUrl = process.env.IAM_E2E_REDIS_URL;
if (!redisUrl?.trim()) throw new Error("IAM_E2E_REDIS_URL is required");
const { db, close } = createE2eDatabase(process.env.DATABASE_URL);
const fault = createUserDocumentWakeFault({
  db,
  redis: redisUrlString().parse(redisUrl),
});

await runMaintenanceCommandWithLifecycle({
  deadlineMs: 20_000,
  run: (signal) => fault.dropWaitingAttributeDefinitionWake(attributeCode, signal),
  shutdown: () => closeMaintenanceResources([fault.close(), close()]),
});
