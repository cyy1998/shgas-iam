import { createOrganizationDocumentWorkerModule } from "@backend/documents/jobs/documents/organization/worker-module";
import { createUserDocumentWorkerModule } from "@backend/documents/jobs/documents/user/worker-module";
import {
  ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY,
  USER_DOCUMENT_WORKER_MODULE_KEY,
} from "@backend/documents/jobs/options";
import { createBackchannelLogoutDispatcher } from "@backend/identity/backchannel-logout";
import { createOidcSigningKeys } from "@backend/platform/runtime/oidc-signing";
import type { WorkerRuntime } from "../runtime.types";
import { BACKCHANNEL_LOGOUT_MODULE_KEY, type WorkerModuleKey } from "./keys";

export interface WorkerQueueRegistration {
  moduleKey: string;
  queueName: string;
  queue: unknown;
}

interface WorkerModule {
  queueRegistrations: WorkerQueueRegistration[];
  startConsumers: () => Promise<void>;
  close: () => Promise<void>;
}

export const workerModuleFactories: Record<WorkerModuleKey, (runtime: WorkerRuntime) => WorkerModule> = {
  [BACKCHANNEL_LOGOUT_MODULE_KEY]: ({ db, env, logger }) => {
    const { currentJwkJson, previousJwkJson } = env.oidc;
    if (!currentJwkJson) throw new Error("Missing back-channel logout signing key");
    const dispatcher = createBackchannelLogoutDispatcher({
      db,
      sql: db.$client,
      logger,
      signer: createOidcSigningKeys({ currentJwkJson, previousJwkJson }),
      ...env.backchannelLogout,
    });
    return {
      queueRegistrations: [],
      startConsumers: dispatcher.start,
      close: dispatcher.stop,
    };
  },
  [USER_DOCUMENT_WORKER_MODULE_KEY]: ({ db, env, redis, logger, clock }) =>
    createUserDocumentWorkerModule({
      db,
      redis: env.redis,
      subjectFactsRedis: redis,
      logger,
      clock,
      config: {
        ...env.userDocument,
        backfillBatchSize: env.userDocument.repair.limit,
        defaultJobOptions: env.jobOptions,
        lockDurationMs: env.bullMqLockDurationMs,
      },
    }),
  [ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY]: ({ db, env, logger, clock }) =>
    createOrganizationDocumentWorkerModule({
      db,
      redis: env.redis,
      logger,
      clock,
      config: {
        ...env.organizationDocument,
        defaultJobOptions: env.jobOptions,
        lockDurationMs: env.bullMqLockDurationMs,
      },
    }),
};
