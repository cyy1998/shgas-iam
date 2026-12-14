import type { SmsChallengeRedisPort } from "@backend/identity/authentication/sms-challenge";
import type { SourceUnitOfWork } from "@backend/platform/db";
import type Redis from "ioredis";
import { bindCredentialTransaction, credentialUnitOfWork } from "./internal/postgres-credentials";
import { createRecoveryCore, type RecoveryCoreDeps } from "./internal/recovery-core";
import { createRedisRecoveryRateLimit } from "./internal/redis-credential-rate-limit";

interface PublicCredentialOperationsDeps extends Omit<RecoveryCoreDeps, "uow" | "rateLimit"> {
  redis: SmsChallengeRedisPort & Pick<Redis, "zrem">;
  uow: SourceUnitOfWork;
}

export function createPublicCredentialOperations({ redis, uow, ...deps }: PublicCredentialOperationsDeps) {
  return createRecoveryCore({
    ...deps,
    rateLimit: createRedisRecoveryRateLimit(redis),
    uow: credentialUnitOfWork(uow, bindCredentialTransaction),
  });
}

export type PublicCredentialOperations = ReturnType<typeof createPublicCredentialOperations>;
