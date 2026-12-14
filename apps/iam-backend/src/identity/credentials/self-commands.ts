import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import type { AuthUserFacts } from "@backend/directory/user/auth-facts";
import type { SmsChallengeRedisPort } from "@backend/identity/authentication/sms-challenge";
import type { SourceTx, SourceUnitOfWork } from "@backend/platform/db";
import { bindCredentialTransaction, credentialUnitOfWork } from "./internal/postgres-credentials";
import { createRedisSubjectBudget } from "./internal/redis-credential-rate-limit";
import { createSelfCommandsCore, type SelfCommandsCoreDeps } from "./internal/self-commands-core";

export type { SelfPasswordChangeAccount } from "./internal/self-commands-core";

export interface UserSelfCommandsDeps
  extends Omit<SelfCommandsCoreDeps, "userRepository" | "uow" | "acquireSubjectBudget"> {
  userRepository: AuthUserFacts;
  redis: SmsChallengeRedisPort;
  recordUserDocumentChange: (
    tx: SourceTx,
    change: Extract<UserDocumentSourceChange, { kind: "user" }>,
  ) => Promise<void>;
  uow: SourceUnitOfWork;
}

export function createUserSelfCommands(
  { redis, uow, recordUserDocumentChange, ...deps }: UserSelfCommandsDeps,
  bindTransaction = bindCredentialTransaction,
) {
  return createSelfCommandsCore({
    ...deps,
    acquireSubjectBudget: createRedisSubjectBudget(redis),
    uow: credentialUnitOfWork(uow, (tx) => ({
      ...bindTransaction(tx),
      recordUserDocumentChange: (change) => recordUserDocumentChange(tx, change),
    })),
  });
}

export type UserSelfCommands = ReturnType<typeof createUserSelfCommands>;
