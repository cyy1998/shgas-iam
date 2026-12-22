import type { SmsChallengeRedisPort } from "@backend/identity/authentication/sms-challenge";
import type { SourceUnitOfWork, SqlSession } from "@backend/platform/db";
import type Redis from "ioredis";
import { bindCredentialTransaction, credentialUnitOfWork } from "./internal/postgres-credentials";
import { createRecoveryCore, type RecoveryCoreDeps } from "./internal/recovery-core";
import { createRedisRecoveryRateLimit } from "./internal/redis-credential-rate-limit";

interface PublicCredentialOperationsDeps extends Omit<RecoveryCoreDeps, "uow" | "rateLimit"> {
  redis: SmsChallengeRedisPort & Pick<Redis, "zrem">;
  uow: SourceUnitOfWork;
  revokeAllUserSessions: (tx: SqlSession, userId: number, reason: "password_reset") => Promise<unknown>;
}

export function createPublicCredentialOperations({
  redis,
  uow,
  revokeAllUserSessions,
  ...deps
}: PublicCredentialOperationsDeps) {
  return createRecoveryCore({
    ...deps,
    rateLimit: createRedisRecoveryRateLimit(redis),
    uow: credentialUnitOfWork(uow, (tx) => ({
      ...bindCredentialTransaction(tx),
      revokeAllUserSessions: (userId, reason) => revokeAllUserSessions(tx.db, userId, reason),
    })),
  });
}

export type PublicCredentialOperations = ReturnType<typeof createPublicCredentialOperations>;
