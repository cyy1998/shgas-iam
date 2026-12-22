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

type WorkerModuleDependencies = {
  db: Parameters<typeof createUserDocumentWorkerModule>[0]["db"];
  runtime: WorkerRuntime;
};

const factories = {
  [BACKCHANNEL_LOGOUT_MODULE_KEY]: ({ db, runtime }: WorkerModuleDependencies) => {
    let dispatcher: ReturnType<typeof createBackchannelLogoutDispatcher> | undefined;
    return {
      key: BACKCHANNEL_LOGOUT_MODULE_KEY,
      queueRegistrations: [],
      async startConsumers() {
        const { currentJwkJson, previousJwkJson } = runtime.env.oidc;
        if (!currentJwkJson) throw new Error("Missing back-channel logout signing key");
        dispatcher ??= createBackchannelLogoutDispatcher({
          db,
          sql: db.$client,
          logger: runtime.logger,
          signer: createOidcSigningKeys({ currentJwkJson, previousJwkJson }),
          ...runtime.env.backchannelLogout,
        });
        await dispatcher.start();
      },
      async close() {
        await dispatcher?.stop();
      },
    };
  },
  [USER_DOCUMENT_WORKER_MODULE_KEY]: ({ db, runtime }: WorkerModuleDependencies) =>
    createUserDocumentWorkerModule({
      db,
      redis: runtime.config.redis,
      subjectFactsRedis: runtime.redis,
      logger: runtime.logger,
      clock: runtime.clock,
      config: {
        ...runtime.config.userDocument,
        backfillBatchSize: runtime.env.userDocument.repair.limit,
        defaultJobOptions: runtime.env.jobOptions,
        lockDurationMs: runtime.env.bullMqLockDurationMs,
      },
    }),
  [ORGANIZATION_DOCUMENT_WORKER_MODULE_KEY]: ({ db, runtime }: WorkerModuleDependencies) =>
    createOrganizationDocumentWorkerModule({
      db,
      redis: runtime.config.redis,
      logger: runtime.logger,
      clock: runtime.clock,
      config: {
        ...runtime.config.organizationDocument,
        defaultJobOptions: runtime.env.jobOptions,
        lockDurationMs: runtime.env.bullMqLockDurationMs,
      },
    }),
} satisfies Record<WorkerModuleKey, (deps: WorkerModuleDependencies) => unknown>;

type WorkerModules = { [Key in keyof typeof factories]: ReturnType<(typeof factories)[Key]> };

export function createWorkerModules(dependencies: WorkerModuleDependencies) {
  return Object.fromEntries(
    Object.entries(factories).map(([key, create]) => [key, create(dependencies)]),
  ) as WorkerModules;
}
