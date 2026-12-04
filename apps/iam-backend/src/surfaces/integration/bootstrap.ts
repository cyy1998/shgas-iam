import { randomUUID } from "node:crypto";
import process from "node:process";
import { createDelegationService } from "@backend/directory/delegation/delegation.service";
import {
  createClientDelegationResolutionReader,
  createResolveClientDelegationsUseCase,
} from "@backend/directory/delegation/resolve";
import { GenericClientRuntimeDtoSchema, toGenericClientRuntimeDto } from "@backend/directory/domain/client";
import { createInternalOrganizationCommands } from "@backend/directory/organization/internal-commands";
import { createInternalOrganizationQueries } from "@backend/directory/organization/internal-queries";
import { createOrganizationRepository } from "@backend/directory/repositories/organization.repository";
import type { OrganizationDocumentSourceChange, UserDocumentSourceChange } from "@backend/directory/source-changes";
import { getActivePurveyorContact, resolveDelegationAccount } from "@backend/directory/user/purveyor-facts";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "@backend/documents/core/organization";
import { createOrganizationDocumentInvalidation } from "@backend/documents/core/organization/producer";
import {
  createInternalUserDocumentQueryRepository,
  createInternalUserDocumentQueryService,
  createUserDocumentSearchRepository,
  createUserDocumentSearchService,
} from "@backend/documents/core/user";
import { createUserDocumentInvalidation } from "@backend/documents/core/user/producer";
import { createOrganizationDocumentWriteResources } from "@backend/documents/jobs/documents/organization/write-resources";
import { createUserDocumentWriteResources } from "@backend/documents/jobs/documents/user/write-resources";
import { createRegisterPurveyorContactUseCase } from "@backend/identity/account-lifecycle/purveyor-registration";
import { acquireIamRootClient, type ClientSnapshotReader } from "@backend/identity/client-snapshot";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import { createGenericClientCache } from "@backend/identity/client-snapshot/generic-cache";
import { createSessionKernel, SessionStorageError } from "@backend/identity/session-kernel";
import { createSmsTransport, type SmsTransportOptions } from "@backend/identity/sms";
import {
  createSubjectAccessBarrier,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { createSubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import { createRedisSubjectAccessStore } from "@backend/identity/subject-access/redis";
import { createSubjectAccessRuntime } from "@backend/identity/subject-access/session-kernel";
import { createOwnedDatabase, type DbTransaction, verifyDatabaseConnection } from "@backend/platform/db";
import { createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import { createClientSnapshotRepository, createGenericClientRepository } from "@backend/platform/db/client-snapshot";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import createApp, { type CreateAppOptions } from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { mapRetryableUnavailableError } from "@backend/platform/http/http";
import { createPublicAuthenticationHandler } from "@backend/platform/http/middlewares/public-authentication";
import { AuthzMaintenanceError, AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { createSourceUnitOfWork, type SourceTx } from "@backend/platform/unit-of-work";
import type Redis from "ioredis";
import type { Logger } from "pino";
import appConfig from "./app.config";
import {
  INTERNAL_QUERY_POOL_MAX,
  INTERNAL_STATEMENT_TIMEOUT_MS,
  PRIMARY_DATABASE_POOL_MAX,
} from "./database-pool-limits";
import { type Env, parseIntegrationApiEnv } from "./env";
import { createInternalAuthenticationHandler } from "./middlewares/internal-client-authentication";
import { createPublicDelegationHandlers } from "./routes/delegations/delegation.handlers";
import { createPublicDelegationRoute } from "./routes/delegations/delegation.index";
import { describeDirectoryReadError, redactDirectoryLogPath } from "./routes/internal/_directory-read-diagnostic";
import { createInternalAuthzRoute } from "./routes/internal/authz";
import { createDelegationHandlers } from "./routes/internal/delegation/delegation.handlers";
import { createDelegationRoute } from "./routes/internal/delegation/delegation.index";
import { createOrganizationHandlers } from "./routes/internal/organization/organization.handlers";
import { createOrganizationRoute } from "./routes/internal/organization/organization.index";
import { createUserHandlers } from "./routes/internal/user/user.handlers";
import { createUserRoute } from "./routes/internal/user/user.index";
import { createProbeRoutes } from "./routes/probes";

export function createDatabaseResource(
  databaseUrl: string,
  applicationName: string,
  { readOnly = false, statementTimeoutMs = INTERNAL_STATEMENT_TIMEOUT_MS } = {},
) {
  const owned = createOwnedDatabase(databaseUrl, {
    max: readOnly ? INTERNAL_QUERY_POOL_MAX : PRIMARY_DATABASE_POOL_MAX,
    connect_timeout: 5,
    idle_timeout: 30,
    connection: {
      application_name: applicationName,
      ...(readOnly && { default_transaction_read_only: true, statement_timeout: statementTimeoutMs }),
    },
  });
  return {
    ...owned,
    withConnection<T>(startQuery: (() => void) | undefined, read: (db: DbTransaction) => Promise<T>) {
      return owned.db.transaction(async (db) => {
        // The driver has acquired a connection. Skip the read if its HTTP budget already expired.
        startQuery?.();
        return await read(db);
      });
    },
  };
}

class IamClientRejectedError extends AuthzUnauthorizedError {}

function createIntegrationSubjectAccess(
  redis: Redis,
  sessionConfig: Env["sessionKernel"],
  clients: ClientSnapshotReader,
) {
  const barrier = createSubjectAccessBarrier({
    clock: { nowDate: () => new Date() },
    random: { uuid: randomUUID },
    store: createRedisSubjectAccessStore({ redis }),
  });
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis,
    ...sessionConfig,
    assertOperationActive: requireSubjectAccessOperation,
  });
  const { operations } = createSubjectAccessRuntime(kernel, barrier);

  const authenticate = createPublicAuthenticationHandler<undefined>({
    async runWithAuthentication(token, clientCode, deliver) {
      if (clientCode !== "iam") throw new AuthzUnauthorizedError("非法访问");

      await operations.run(async (operation) => {
        const result = await kernel
          .forOperation(operation)
          .resolveUserSession(token)
          .catch((error: unknown) => {
            if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError();
            throw error;
          });
        if (result.status === "corrupt") throw new SubjectAccessUnavailableError();
        if (result.status !== "resolved") throw new AuthzUnauthorizedError("未登录");
        const user = result.value.userSession;
        await operation.acquireForSession({
          principalSessionId: user.userSessionId,
          subjectIdentifier: user.subjectIdentifier,
          subjectContext: user.subjectContext,
        });
        const client = await acquireIamRootClient(clients);
        if (client.kind === "maintenance") throw new AuthzMaintenanceError();
        if (client.kind !== "accepted") throw new IamClientRejectedError("非法访问");
        await deliver({
          authenticationContext: { subjectIdentifier: user.subjectIdentifier, authenticatedClientCode: clientCode },
          subjectDeliveryCapability: undefined,
        });
      });
    },
    runWithCapability: (_context, _capability, next) => next(),
    mapRetryableError: mapRetryableUnavailableError,
    shouldPreserveSessionCookie: (error, clientCode) => clientCode !== "iam" || error instanceof IamClientRejectedError,
    retryAfterSeconds: 3,
  });
  return { authenticate, barrier };
}

function getPurveyorWelcomeMessage(name: string) {
  return `尊敬的${name}：
诚挚邀请贵司成为我司的候选供应商。请通过网站 https://tender.shgas.com.cn/tender-portal/ 完成相关信息登记，登录时请选择“手机号验证码登录”方式。感谢贵司的支持与配合！
上海燃气有限公司`;
}

export interface CreateIntegrationApiOptions {
  env?: Env;
  logger?: Logger;
  smsFetch?: SmsTransportOptions["fetch"];
  statementTimeoutMs?: number;
  handlerBudgetMs?: number;
}

async function createIntegrationRuntime(options: CreateIntegrationApiOptions = {}) {
  const env = options.env ?? parseIntegrationApiEnv();
  const logger =
    options.logger ??
    createLogger({
      nodeEnv: env.nodeEnv,
      logLevel: env.log.level,
      logFormat: env.log.format,
      sourceApp: LoggerSourceApp.IntegrationApi,
    });
  const cleanups: Array<() => void | Promise<void>> = [];
  let closing: Promise<void> | undefined;
  function close() {
    closing ??= (async () => {
      const results = await Promise.allSettled(cleanups.map(async (cleanup) => cleanup()));
      const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
      if (failures.length) throw new AggregateError(failures, "Integration API resource shutdown failed");
    })();
    return closing;
  }

  try {
    const primary = createDatabaseResource(env.databaseUrl, "iam-integration-api");
    cleanups.push(primary.close);
    const redis = createOwnedRedisClient(env.redis);
    cleanups.push(() => redis.disconnect());
    redis.on("error", (error) =>
      logger.warn({ event: "integration.redis.connection_failed", errorType: error.name }, "Redis connection failed"),
    );
    const readPool = { readOnly: true, statementTimeoutMs: options.statementTimeoutMs };
    const userQuery = createDatabaseResource(env.databaseUrl, "iam-integration-api-internal-user", readPool);
    cleanups.push(userQuery.close);
    const organizationQuery = createDatabaseResource(
      env.databaseUrl,
      "iam-integration-api-internal-organization",
      readPool,
    );
    cleanups.push(organizationQuery.close);
    const delegationQuery = createDatabaseResource(
      env.databaseUrl,
      "iam-integration-api-internal-delegation",
      readPool,
    );
    cleanups.push(delegationQuery.close);
    const userDocuments = createUserDocumentWriteResources({ redis: env.redis, logger });
    cleanups.push(userDocuments.close);
    const organizationDocuments = createOrganizationDocumentWriteResources({ redis: env.redis, logger });
    cleanups.push(organizationDocuments.close);

    const router = createRouter().route(
      "/",
      createProbeRoutes(
        async () => {
          if (redis.status !== "ready") throw new Error("Redis is unavailable");
          await redis.ping();
        },
        () => verifyDatabaseConnection(primary.db),
      ),
    );
    const auditLogWriter = createAuditLogWriter({
      sourceApp: "iam",
      auditRepository: createAuditRepository(primary.db),
    });
    const uow = createSourceUnitOfWork(primary.db, logger);
    const clock = { nowDate: () => new Date() };
    function recordUserDocumentChanges(tx: SourceTx, changes: readonly UserDocumentSourceChange[]) {
      return createUserDocumentInvalidation({
        db: tx.db,
        jobProducer: userDocuments.jobProducer,
        lifecycle: tx,
        clock,
      }).recordChanges(changes);
    }
    function recordOrganizationDocumentChanges(tx: SourceTx, changes: readonly OrganizationDocumentSourceChange[]) {
      return createOrganizationDocumentInvalidation({
        db: tx.db as DbTransaction,
        jobProducer: organizationDocuments.jobProducer,
        lifecycle: tx,
        clock,
      }).recordChanges(changes);
    }
    const client = createGenericClientCache({
      redis,
      schema: GenericClientRuntimeDtoSchema,
      source: createGenericClientRepository(primary.db, toGenericClientRuntimeDto),
    });
    router.route("/", createInternalAuthzRoute(client.getClientBySecret, logger));
    const snapshots = createClientSnapshots({ redis, source: createClientSnapshotRepository(primary.db) });
    const subjectAccess = createIntegrationSubjectAccess(redis, env.sessionKernel, snapshots.client);
    const delegation = createDelegationService({
      db: primary.db,
      recordAudit: async (tx, event) =>
        createAuditLogWriter({ sourceApp: "iam", auditRepository: createAuditRepository(tx) }).recordAuditLog(event),
    });
    const personal = createPublicDelegationHandlers({
      delegation,
      resolveAccount: (subjectIdentifier) => resolveDelegationAccount(primary.db, subjectIdentifier),
    });
    router.route("/", createPublicDelegationRoute(personal, subjectAccess.authenticate));

    const sms = env.sms && createSmsTransport({ config: env.sms, clock: { now: Date.now }, fetch: options.smsFetch });
    const subjectAccessLifecycle = createSubjectAccessLifecycle({
      barrier: subjectAccess.barrier,
      logger,
      random: { uuid: randomUUID },
      transitionIntent: createSubjectAccessTransitionRepository(primary.db),
    });
    const registerPurveyorContact = createRegisterPurveyorContactUseCase({
      uow,
      uuid: randomUUID,
      getActiveUserByMobile: (mobile) => getActivePurveyorContact(primary.db, mobile),
      recordAuditLog: auditLogWriter.recordAuditLog,
      recordUserDocumentChanges,
      runSubjectAccess: subjectAccessLifecycle.run,
      sendWelcomeSms:
        env.nodeEnv === "production"
          ? async (mobile, name) => {
              if (!sms) throw new Error("Production welcome SMS is not configured");
              const response = await sms.sendMessage(mobile, getPurveyorWelcomeMessage(name));
              await response.body?.cancel().catch(() => undefined);
            }
          : undefined,
    });

    const organizationService = {
      ...createInternalOrganizationQueries(createOrganizationRepository(primary.db).getOrganizationByCode),
      ...createInternalOrganizationCommands({ uow, recordOrganizationDocumentChanges, recordUserDocumentChanges }),
    };
    const organizations = createOrganizationHandlers({
      handlerBudgetMs: options.handlerBudgetMs,
      auditLogWriter,
      organizationService,
      organizationDocument: createOrganizationDocumentQueryService({
        repository: {
          searchCurrentDocuments: (filter, sort, pagination, plan, startQuery) =>
            organizationQuery.withConnection(startQuery, (db) =>
              createOrganizationDocumentQueryRepository(db).searchCurrentDocuments(filter, sort, pagination, plan),
            ),
          getCurrentDocumentByCode: (code, startQuery) =>
            organizationQuery.withConnection(startQuery, (db) =>
              createOrganizationDocumentQueryRepository(db).getCurrentDocumentByCode(code),
            ),
        },
      }),
    });
    const users = createUserHandlers({
      handlerBudgetMs: options.handlerBudgetMs,
      registerPurveyorContact,
      internalUserDocumentQuery: createInternalUserDocumentQueryService({
        documentRepository: {
          getCurrentByUsername: (username, startQuery) =>
            userQuery.withConnection(startQuery, (db) =>
              createInternalUserDocumentQueryRepository(db).getCurrentByUsername(username),
            ),
        },
      }),
      userDocumentSearch: createUserDocumentSearchService({
        documentRepository: {
          searchCurrentDocuments: (filter, clientCode, sort, pagination, plan, startQuery) =>
            userQuery.withConnection(startQuery, (db) =>
              createUserDocumentSearchRepository(db).searchCurrentDocuments(filter, clientCode, sort, pagination, plan),
            ),
        },
      }),
    });
    const delegations = createDelegationHandlers({
      delegationService: delegation,
      resolveClientDelegations: createResolveClientDelegationsUseCase({
        clock,
        resolveCurrent: createClientDelegationResolutionReader(delegationQuery.db),
      }),
    });
    const internal = createRouter()
      .basePath("/internal")
      .use("/*", createInternalAuthenticationHandler({ getClientBySecret: client.getClientBySecret }))
      .route("/", createOrganizationRoute(organizations))
      .route("/", createUserRoute(users))
      .route("/", createDelegationRoute(delegations));
    router.route("/", internal);

    const routes: CreateAppOptions["routes"] = {
      "./src/routes/integration/integration.index.ts": { default: router },
    };
    return { env, logger, routes, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Integration API startup and cleanup failed");
    }
    throw error;
  }
}

export async function createIntegrationApiApp(options: CreateIntegrationApiOptions = {}) {
  const { env, logger, routes, close } = await createIntegrationRuntime(options);
  try {
    const app = createApp(appConfig, {
      env,
      logger,
      routes,
      middlewares: {},
      redactLogPath: redactDirectoryLogPath,
      describeHandledError: describeDirectoryReadError,
    });
    return { app, close, port: env.port, hostname: env.hostname, logger };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Integration API app initialization and cleanup failed");
    }
    throw error;
  }
}

export async function startIntegrationApi(options: CreateIntegrationApiOptions & { hostname?: string } = {}) {
  const { app, close, port, hostname, logger } = await createIntegrationApiApp(options);
  const server = await Promise.resolve()
    .then(() => Bun.serve({ hostname: options.hostname ?? hostname, port, fetch: app.fetch }))
    .catch(async (error: unknown) => {
      try {
        await close();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Integration API listen and cleanup failed");
      }
      throw error;
    });
  const signals = ["SIGINT", "SIGTERM"] as const;
  let receivedSignal!: () => void;
  const stopping = new Promise<void>((resolve) => {
    receivedSignal = resolve;
    for (const signal of signals) process.on(signal, receivedSignal);
  });
  logger.info({ event: "integration.api.started", port: server.port }, `server: http://localhost:${server.port}`);
  await stopping;
  logger.info({ event: "integration.api.stopping" }, "Integration API stopping");

  const drainDeadline = setTimeout(() => void server.stop(true), 5_000);
  try {
    try {
      await server.stop(false);
    } finally {
      clearTimeout(drainDeadline);
      await close();
    }
    logger.info({ event: "integration.api.stopped" }, "Integration API stopped");
  } finally {
    for (const signal of signals) process.off(signal, receivedSignal);
  }
}
