import { randomUUID } from "node:crypto";
import { createDelegationService } from "@backend/directory/delegation";
import {
  createClientDelegationResolutionReader,
  createResolveClientDelegationsUseCase,
} from "@backend/directory/delegation/resolve";
import { createInternalOrganizationCommands } from "@backend/directory/organization/internal-commands";
import {
  createInternalOrganizationQueries,
  readEnabledOrganizationByCode,
} from "@backend/directory/organization/internal-queries";
import { createSystemConfigReader } from "@backend/directory/system-config/runtime";
import { getActivePurveyorContact, resolveDelegationAccount } from "@backend/directory/user/purveyor-facts";
import { createRegisterPurveyorContactUseCase } from "@backend/directory/user/purveyor-registration";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "@backend/documents/core/organization";
import {
  createInternalUserDocumentQueryRepository,
  createInternalUserDocumentQueryService,
  createUserDocumentSearchRepository,
  createUserDocumentSearchService,
} from "@backend/documents/core/user";
import { createOrganizationDocumentWriteResources } from "@backend/documents/jobs/documents/organization/write-resources";
import { createUserDocumentWriteResources } from "@backend/documents/jobs/documents/user/write-resources";
import {
  type ClientSnapshotReader,
  createClientSnapshotRuntime,
  createGenericClientRuntime,
} from "@backend/identity/client-snapshot";
import { createSmsTransport, type SmsTransportOptions } from "@backend/identity/sms";
import {
  createIamRootSessionService,
  createSubjectAccessSessionStack,
  IamRootClientUnauthorizedError,
} from "@backend/identity/subject-access";
import { createDatabasePool, type DbTransaction, verifyDatabaseConnection } from "@backend/platform/db";
import { createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import createApp, { type CreateAppOptions } from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { mapRetryableUnavailableError } from "@backend/platform/http/http";
import { createPublicAuthenticationHandler } from "@backend/platform/http/middlewares/public-authentication";
import { runWithCleanupOnError, serveHttpServer } from "@backend/platform/http/server-lifecycle";
import type { DatabasePoolConfig } from "@backend/platform/runtime/env-schema";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { createSourceUnitOfWork } from "@backend/platform/unit-of-work";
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
  {
    readOnly = false,
    max = readOnly ? INTERNAL_QUERY_POOL_MAX : PRIMARY_DATABASE_POOL_MAX,
    idleTimeoutSeconds = 30,
    connectTimeoutSeconds = 5,
    statementTimeoutMs = readOnly ? INTERNAL_STATEMENT_TIMEOUT_MS : undefined,
  }: Partial<DatabasePoolConfig> & { readOnly?: boolean } = {},
) {
  const owned = createDatabasePool(
    databaseUrl,
    { max, idleTimeoutSeconds, connectTimeoutSeconds, statementTimeoutMs },
    applicationName,
    { readOnly },
  );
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

function createIntegrationSubjectAccess(
  { kernel, operations }: Pick<ReturnType<typeof createSubjectAccessSessionStack>, "kernel" | "operations">,
  clients: ClientSnapshotReader,
  retryAfterSeconds: number,
) {
  const iamRoots = createIamRootSessionService({ kernel, clients });

  const authenticate = createPublicAuthenticationHandler<undefined>({
    async runWithAuthentication(token, clientCode, deliver) {
      if (clientCode !== "iam") throw new AuthzUnauthorizedError("非法访问");

      await operations.run(async (operation) => {
        const { observation } = await iamRoots.forOperation(operation).authenticateRoot(token, {
          rejectedMessage: "非法访问",
        });
        await deliver({
          authenticationContext: {
            subjectIdentifier: observation.userSession.subjectIdentifier,
            authenticatedClientCode: clientCode,
          },
          subjectDeliveryCapability: undefined,
        });
      });
    },
    runWithCapability: (_context, _capability, next) => next(),
    mapRetryableError: mapRetryableUnavailableError,
    shouldPreserveSessionCookie: (error, clientCode) =>
      clientCode !== "iam" || error instanceof IamRootClientUnauthorizedError,
    retryAfterSeconds,
  });
  return { authenticate };
}

type PurveyorWelcomeConfig = { portalUrl: string; welcomeSignName: string };

function getPurveyorWelcomeMessage(name: string, { portalUrl, welcomeSignName }: PurveyorWelcomeConfig) {
  return `尊敬的${name}：
诚挚邀请贵司成为我司的候选供应商。请通过网站 ${portalUrl} 完成相关信息登记，登录时请选择“手机号验证码登录”方式。感谢贵司的支持与配合！
${welcomeSignName}`;
}

export function createPurveyorWelcomeSms(
  env: Pick<Env, "nodeEnv" | "sms">,
  readConfig: () => Promise<PurveyorWelcomeConfig>,
  smsFetch?: SmsTransportOptions["fetch"],
) {
  if (env.nodeEnv !== "production") return undefined;
  const sms = env.sms && {
    transport: createSmsTransport({ config: env.sms, clock: { now: Date.now }, fetch: smsFetch }),
    timeoutMs: env.sms.timeoutMs,
  };
  return async (mobile: string, name: string) => {
    if (!sms) throw new Error("Production welcome SMS is not configured");
    const response = await sms.transport.sendMessage(
      mobile,
      getPurveyorWelcomeMessage(name, await readConfig()),
      AbortSignal.timeout(sms.timeoutMs),
    );
    await response.body?.cancel().catch(() => undefined);
  };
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
      extraRedactPaths: env.log.extraRedactPaths,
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

  return runWithCleanupOnError(createRuntime, close, "Integration API startup and cleanup failed");

  function createRuntime() {
    const primary = createDatabaseResource(env.databaseUrl, "iam-integration-api", env.dbPool);
    cleanups.push(primary.close);
    const redis = createOwnedRedisClient(env.redis);
    cleanups.push(() => redis.disconnect());
    redis.on("error", (error) =>
      logger.warn({ event: "integration.redis.connection_failed", errorType: error.name }, "Redis connection failed"),
    );
    const readPool = {
      ...env.dbPool,
      readOnly: true,
      max: env.internal.poolMax,
      statementTimeoutMs: options.statementTimeoutMs ?? env.internal.statementTimeoutMs,
    };
    const handlerBudgetMs = options.handlerBudgetMs ?? env.internal.handlerTimeoutMs;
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
    const clock = { nowDate: () => new Date() };
    const userDocuments = createUserDocumentWriteResources({ redis: env.redis, logger, clock });
    cleanups.push(userDocuments.close);
    const organizationDocuments = createOrganizationDocumentWriteResources({ redis: env.redis, logger, clock });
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
    const systemConfig = createSystemConfigReader({ db: primary.db, redis, logger });
    const readPurveyorConfig = () => systemConfig.readSection("purveyor_registration");
    const client = createGenericClientRuntime({ db: primary.db, redis, ttlSeconds: env.clientCacheTtlSeconds });
    router.route("/", createInternalAuthzRoute(client.getClientBySecret, logger));
    const snapshots = createClientSnapshotRuntime({ db: primary.db, redis, ttlSeconds: env.clientCacheTtlSeconds });
    const sessionStack = createSubjectAccessSessionStack({
      db: primary.db,
      redis,
      logger,
      ttlSeconds: env.subjectAccessCacheTtlSeconds,
      sessionKernel: { ...env.sessionKernel, readSessionTtls: () => systemConfig.readSection("session") },
    });
    const subjectAccess = createIntegrationSubjectAccess(sessionStack, snapshots.client, env.http.retryAfterSeconds);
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

    const registerPurveyorContact = createRegisterPurveyorContactUseCase({
      uow,
      uuid: randomUUID,
      getActiveUserByMobile: (mobile) => getActivePurveyorContact(primary.db, mobile),
      recordAuditLog: auditLogWriter.recordAuditLog,
      recordUserDocumentChanges: userDocuments.recordChanges,
      invalidateSubjectAccess: sessionStack.store.invalidate,
      readDefaultPositionCode: async () => (await readPurveyorConfig()).defaultPositionCode,
      sendWelcomeSms: createPurveyorWelcomeSms(env, readPurveyorConfig, options.smsFetch),
    });

    const organizationService = {
      ...createInternalOrganizationQueries((code) => readEnabledOrganizationByCode(primary.db, code)),
      ...createInternalOrganizationCommands({
        uow,
        recordOrganizationDocumentChanges: organizationDocuments.recordChanges,
        recordUserDocumentChanges: userDocuments.recordChanges,
      }),
    };
    const organizations = createOrganizationHandlers({
      handlerBudgetMs,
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
      handlerBudgetMs,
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
      handlerBudgetMs,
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
  }
}

export async function createIntegrationApiApp(options: CreateIntegrationApiOptions = {}) {
  const { env, logger, routes, close } = await createIntegrationRuntime(options);
  return runWithCleanupOnError(
    () => {
      const app = createApp(appConfig, {
        env,
        logger,
        routes,
        middlewares: {},
        redactLogPath: redactDirectoryLogPath,
        describeHandledError: describeDirectoryReadError,
      });
      return { app, close, port: env.port, hostname: env.hostname, logger, env };
    },
    close,
    "Integration API app initialization and cleanup failed",
  );
}

export async function startIntegrationApi(options: CreateIntegrationApiOptions & { hostname?: string } = {}) {
  const { app, close, port, hostname, logger, env } = await createIntegrationApiApp(options);
  const { stopped } = await serveHttpServer({
    drainTimeoutMs: env.http.drainTimeoutMs,
    transport: env.http,
    listen: { hostname: options.hostname ?? hostname, port, fetch: app.fetch },
    close,
    listenFailureMessage: "Integration API listen and cleanup failed",
    onStarted: (server) =>
      logger.info({ event: "integration.api.started", port: server.port }, `server: http://localhost:${server.port}`),
    onStopping: () => logger.info({ event: "integration.api.stopping" }, "Integration API stopping"),
    onStopped: () => logger.info({ event: "integration.api.stopped" }, "Integration API stopped"),
  });
  await stopped;
}
