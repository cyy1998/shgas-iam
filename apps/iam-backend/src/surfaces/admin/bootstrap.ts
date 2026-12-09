import { randomInt } from "node:crypto";
import process from "node:process";
import {
  type AdminAuditService,
  createAdminAuditService,
  createAdminAuditWriter,
  createAuditRepository,
} from "@backend/directory/admin/audit";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import {
  createRoleAssignmentResolver,
  type RoleAssignmentResolver,
} from "@backend/directory/assignment-resolution/role-assignment";
import {
  createAdminAuthorizationPolicy,
  createHrAdministrationScopeResolver,
} from "@backend/directory/authorization/admin";
import {
  type ClientSsoServiceDeps,
  createClientAdmin,
  createClientAdmissionRepository,
  createClientAdmissionService,
  createClientRepository,
  createClientSsoRepository,
  createClientSsoService,
} from "@backend/directory/client/admin";
import { createCustomAttributeAdmin, createCustomAttributeRepository } from "@backend/directory/custom-attribute/admin";
import { createDelegationService } from "@backend/directory/delegation";
import {
  createAdminEmploymentCommands,
  createEmploymentRepository,
  createEmploymentService,
} from "@backend/directory/employment/admin";
import { createOrganizationAdmin, createOrganizationRepository } from "@backend/directory/organization/admin";
import {
  createOrganizationResponsibilityAdminCommands,
  createOrganizationResponsibilityRepository,
  createOrganizationResponsibilityService,
} from "@backend/directory/organization-responsibility/admin";
import { createPositionAdmin, createPositionRepository } from "@backend/directory/position/admin";
import { createRoleAdmin, createRoleRepository } from "@backend/directory/role/admin";
import { createSystemConfigAdmin } from "@backend/directory/system-config/admin";
import {
  createSystemConfigCacheInvalidation,
  createSystemConfigReader,
} from "@backend/directory/system-config/runtime";
import {
  type AdminUserCommandDeps,
  type AdminUserQueryDeps,
  createAdminUserCommands,
  createAdminUserQueries,
} from "@backend/directory/user/admin";
import { createUserFacts, type UserFacts } from "@backend/directory/user/facts";
import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import { UserDocumentFilterSchema } from "@backend/documents/core/user/query";
import {
  createOrganizationDocumentRecorder,
  createOrganizationDocumentWriteResources,
  type OrganizationDocumentJobProducer,
} from "@backend/documents/jobs/documents/organization/write-resources";
import {
  createUserDocumentRecorder,
  createUserDocumentWriteResources,
} from "@backend/documents/jobs/documents/user/write-resources";
import {
  type ClientCacheInvalidationRuntime,
  type ClientSnapshotRedis,
  createClientCacheInvalidationRuntime,
  createClientSnapshotRuntime,
} from "@backend/identity/client-snapshot";
import { createLoginRestriction, type LoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import { createRedisLoginRestrictionStore } from "@backend/identity/login-restriction/redis-login-restriction-store";
import type { SessionKernel } from "@backend/identity/session-kernel";
import {
  type AdminSessionCommandDeps,
  createAdminAccountQueries,
  createAdminLifecycleRevocation,
  createAdminRootResolver,
  createAdminSessionCommands,
  createAdminSessionInventory,
  createAdminSessionQueries,
} from "@backend/identity/session-management/admin";
import {
  createSubjectAccessRuntime,
  createSubjectAccessSessionStack,
  type SubjectAccessOperation,
  type SubjectAccessReadPort,
} from "@backend/identity/subject-access";
import { createDatabasePool, type Database, type DbClient, verifyDatabaseConnection } from "@backend/platform/db";
import { type AuditLogWriter, createAuditRepository as createAuditWriterRepository } from "@backend/platform/db/audit";
import createApp, { type CreateAppOptions } from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { runWithCleanupOnError, serveHttpServer } from "@backend/platform/http/server-lifecycle";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createPasswordHasher } from "@backend/platform/runtime/password-hasher";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { createRuntimeClock, createRuntimeRandom } from "@backend/platform/runtime/runtime-primitives";
import { type AfterCommitLoggerPort, createSourceUnitOfWork } from "@backend/platform/unit-of-work";
import { createAdminTrpcOperationSurface } from "@backend/surfaces/admin/lib/admin-trpc-operation.surface";
import { createAdminAuthorizationContextHandler } from "@backend/surfaces/admin/middlewares/admin-authorization.context";
import {
  type CreateAdminRootAuthenticationHandlersDeps,
  createAdminRootAuthenticationHandlers,
} from "@backend/surfaces/admin/middlewares/authentication.handler";
import { createAuditAdapter } from "@backend/surfaces/admin/routes/admin/audit/audit.adapter";
import { createAdminAuthorizationAdapter } from "@backend/surfaces/admin/routes/admin/authorization/authorization.adapter";
import { createClientAdapter } from "@backend/surfaces/admin/routes/admin/client/client.adapter";
import { createClientAdmissionAdapter } from "@backend/surfaces/admin/routes/admin/client-admission/client-admission.adapter";
import { createClientSsoAdapter } from "@backend/surfaces/admin/routes/admin/client-sso/client-sso.adapter";
import { createCustomAttributeAdapter } from "@backend/surfaces/admin/routes/admin/custom-attribute/custom-attribute.adapter";
import { createDelegationAdapter } from "@backend/surfaces/admin/routes/admin/delegation/delegation.adapter";
import { createEmploymentAdapter } from "@backend/surfaces/admin/routes/admin/employment/employment.adapter";
import { createOrganizationAdapter } from "@backend/surfaces/admin/routes/admin/organization/organization.adapter";
import { createOrganizationResponsibilityAdapter } from "@backend/surfaces/admin/routes/admin/organization-responsibility/organization-responsibility.adapter";
import { createPositionAdapter } from "@backend/surfaces/admin/routes/admin/position/position.adapter";
import { createRoleAdapter } from "@backend/surfaces/admin/routes/admin/role/role.adapter";
import { createSessionManagementAdapter } from "@backend/surfaces/admin/routes/admin/session-management/session-management.adapter";
import { createSystemConfigAdapter } from "@backend/surfaces/admin/routes/admin/system-config/system-config.adapter";
import { createUserAdapter } from "@backend/surfaces/admin/routes/admin/user/user.adapter";
import { createTrpcMiddlewares } from "@backend/surfaces/admin/routes/trpc/_middleware";
import { createTrpcRoute } from "@backend/surfaces/admin/routes/trpc/trpc.index";
import { createAdminRouter } from "@backend/surfaces/admin/trpc/routers/admin";
import { createAppRouter } from "@backend/surfaces/admin/trpc/trpc.router";
import { OK, SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import appConfig from "./app.config";
import { type Env, parseAdminApiEnv } from "./env";

export interface CreateAdminApiCompositionOptions {
  db?: Database;
  env?: Env;
  logger?: ReturnType<typeof createLogger>;
}

export async function createAdminApiComposition(options: CreateAdminApiCompositionOptions = {}) {
  const compositionEnv = options.env ?? parseAdminApiEnv();
  const compositionLogger =
    options.logger ??
    createLogger({
      nodeEnv: compositionEnv.nodeEnv,
      logLevel: compositionEnv.log.level,
      logFormat: compositionEnv.log.format,
      extraRedactPaths: compositionEnv.log.extraRedactPaths,
      sourceApp: LoggerSourceApp.AdminApi,
    });
  const cleanups: Array<() => void | Promise<void>> = [];
  let closing: Promise<void> | undefined;

  function close() {
    closing ??= (async () => {
      const results = await Promise.allSettled(cleanups.map(async (cleanup) => cleanup()));
      const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
      if (failures.length) throw new AggregateError(failures, "Admin API resource shutdown failed");
    })();
    return closing;
  }

  return runWithCleanupOnError(compose, close, "Admin API composition and cleanup failed");

  function compose() {
    let compositionDb = options.db;
    if (!compositionDb) {
      const owned = createDatabasePool(compositionEnv.databaseUrl, compositionEnv.dbPool, "iam-admin-api");
      cleanups.push(owned.close);
      compositionDb = owned.db;
    }
    const redis = createOwnedRedisClient(compositionEnv.redis);
    cleanups.push(() => redis.disconnect());
    redis.on("error", (error) =>
      compositionLogger.warn(
        { event: "admin.redis.connection_failed", errorType: error.name },
        "Redis connection failed",
      ),
    );
    const runtime = createAdminApiRuntime({ db: compositionDb, env: compositionEnv, logger: compositionLogger, redis });
    const session = createAdminApiSession({ runtime, db: compositionDb });
    const roleAssignmentResolver = createRoleAssignmentResolver(compositionDb);
    const hrAdministrationScopeResolver = createHrAdministrationScopeResolver({
      db: compositionDb,
      roleAssignmentResolver,
      adminClientCodes: compositionEnv.auth.adminClientCodes,
    });
    const repositories = createAdminApiRepositories(compositionDb);
    const auditService = createAdminAuditService({ auditRepository: repositories.audit });
    const authorizationPolicy = createAdminAuthorizationPolicy({
      hrAdministrationScopeResolver,
      logger: runtime.logger,
    });
    const userDocumentWrites = createUserDocumentWriteResources({
      redis: compositionEnv.redis,
      logger: runtime.logger,
    });
    cleanups.push(userDocumentWrites.close);
    const userDocumentJobProducer = userDocumentWrites.jobProducer;
    const organizationDocumentWrites = createOrganizationDocumentWriteResources({
      redis: compositionEnv.redis,
      logger: runtime.logger,
    });
    cleanups.push(organizationDocumentWrites.close);
    const source = createAdminDirectoryCommandDependencies({
      db: compositionDb,
      logger: runtime.logger,
      jobProducer: userDocumentJobProducer,
      organizationDocumentJobProducer: organizationDocumentWrites.jobProducer,
      clock: runtime.clock,
    });
    const services = createAdminApiServices({
      db: compositionDb,
      auditService,
      roleAssignmentResolver,
      repositories,
      runtime,
      session,
      source,
    });
    const useCases = createAdminApiCommands({
      source,
      sessionRevocation: services.rootSecurity.lifecycleRevocation,
      invalidateSubjectAccess: session.subjectAccess.invalidate,
      userReader: repositories.user,
    });
    const db = compositionDb;
    const routeComposition = createAdminApiRouteComposition({
      auditService,
      runtime,
      services,
      useCases,
      verifyDatabase: () => verifyDatabaseConnection(db),
    });

    const middlewares = {
      "./src/routes/trpc/_middleware.ts": {
        default: createTrpcMiddlewares(
          services.rootSecurity.authentication,
          createAdminAuthorizationContextHandler(authorizationPolicy),
        ),
      },
    };
    const app = createApp(appConfig, {
      env: compositionEnv,
      logger: compositionLogger,
      routes: routeComposition.routes,
      middlewares,
    });
    return {
      app,
      close,
      env: compositionEnv,
      logger: compositionLogger,
      repositories,
      runtime,
      session,
      clientSnapshots: services.clientSnapshots,
    };
  }
}

export async function startAdminApi() {
  const { app, close, env, logger } = await createAdminApiComposition();
  const { stopped } = await serveHttpServer({
    drainTimeoutMs: env.http.drainTimeoutMs,
    transport: env.http,
    listen: { hostname: env.hostname, port: env.port, fetch: app.fetch },
    close,
    listenFailureMessage: "Admin API listen and cleanup failed",
    oncePerSignal: true,
    onStarted: (server) =>
      logger.info(
        { event: "admin.api.started", port: server.port },
        `server: http://${env.hostname ?? "localhost"}:${server.port}`,
      ),
  });
  await stopped;
  process.exit(0);
}

function generateRandomPassword(length: number) {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const digits = "0123456789";
  const chars = letters + digits;
  const password = Array.from({ length }, () => chars.charAt(randomInt(chars.length)));
  const letterIndex = randomInt(length);
  const digitIndex = (letterIndex + randomInt(1, length)) % length;
  password[letterIndex] = letters.charAt(randomInt(letters.length));
  password[digitIndex] = digits.charAt(randomInt(digits.length));
  return password.join("");
}

function createAdminApiRuntime(options: {
  db: Database;
  env: Env;
  logger: ReturnType<typeof createLogger>;
  redis: ReturnType<typeof createOwnedRedisClient>;
}) {
  const { env: runtimeEnv, logger: runtimeLogger, redis: runtimeRedis } = options;
  const systemConfig = createSystemConfigReader({ db: options.db, redis: runtimeRedis, logger: runtimeLogger });
  return {
    systemConfig,
    logger: runtimeLogger,
    redis: runtimeRedis,
    passwordHasher: createPasswordHasher(runtimeEnv.passwordHashRounds),
    random: {
      ...createRuntimeRandom(),
      password: async () =>
        generateRandomPassword((await systemConfig.readSection("account_policy")).generatedPasswordLength),
    },
    clock: createRuntimeClock(),
    config: runtimeEnv,
    clientCache: createClientCacheInvalidationRuntime({ redis: runtimeRedis, logger: runtimeLogger }),
  };
}

type AdminApiRuntimePorts = ReturnType<typeof createAdminApiRuntime>;

interface CreateAdminApiSessionOptions {
  runtime: AdminApiRuntimePorts;
  db: DbClient;
}

function createAdminApiSession(options: CreateAdminApiSessionOptions) {
  const loginRestriction = createLoginRestriction({
    clock: options.runtime.clock,
    random: options.runtime.random,
    readConfig: () => options.runtime.systemConfig.readSection("login_restriction"),
    store: createRedisLoginRestrictionStore({
      redis: options.runtime.redis,
    }),
  });
  const { store, kernel, operations, revocation } = createSubjectAccessSessionStack({
    db: options.db,
    redis: options.runtime.redis,
    logger: options.runtime.logger,
    ttlSeconds: options.runtime.config.subjectAccessCacheTtlSeconds,
    sessionKernel: {
      ...options.runtime.config.sessionKernel,
      readSessionTtls: () => options.runtime.systemConfig.readSection("session"),
    },
  });
  return { kernel, runtime: { operations, revocation }, loginRestriction, subjectAccess: store };
}

type AdminApiSession = ReturnType<typeof createAdminApiSession>;

export interface RootSecurityCompositionOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  store: SubjectAccessReadPort;
  user: Omit<AdminUserCommandDeps, "sessionRevocation" | "resetPasswordSessionEffect"> &
    AdminUserQueryDeps & {
      userRepository: UserFacts;
    };
  sessions: {
    audit: AuditLogWriter;
    logger: AdminSessionCommandDeps["logger"];
    users: UserFacts;
    loginRestrictions: LoginRestriction;
  };
  config: CreateAdminRootAuthenticationHandlersDeps["config"];
}

/** Authentication and management use the same root session generation. */
export function createRootSecurityComposition(
  options: RootSecurityCompositionOptions,
  { operations, revocation } = createSubjectAccessRuntime(options.kernel, options.store),
) {
  const { audit, logger, loginRestrictions, users } = options.sessions;
  const lifecycleRevocation = createAdminLifecycleRevocation(revocation, logger);
  const sessionCommands = createAdminSessionCommands({
    ...revocation,
    ...users,
    ...loginRestrictions,
    ...audit,
    logger,
  });
  const sessionManagement = {
    revokeSessions: sessionCommands.revokeSessions,
    releaseLoginRestriction: sessionCommands.releaseLoginRestriction,
    ...createAdminSessionQueries({
      ...users,
      ...loginRestrictions,
      listPrincipalSessions: createAdminSessionInventory(options.kernel, operations),
    }),
  };
  const userCommands = createAdminUserCommands({
    ...options.user,
    sessionRevocation: lifecycleRevocation,
    resetPasswordSessionEffect: sessionCommands.resetPasswordSessionEffect,
  });
  const userQueries = createAdminUserQueries(options.user);
  const accountQueries = createAdminAccountQueries({
    getUserDetailForAdmin: userQueries.getUserDetailForAdmin,
    getUserBySubjectIdentifierForPermittedAdmin:
      options.user.userRepository.getUserBySubjectIdentifierForPermittedAdmin,
  });
  const user = { ...userQueries, ...userCommands };
  const authentication = createAdminRootAuthenticationHandlers({
    subjectAccess: operations,
    userService: accountQueries,
    config: options.config,
    resolveRoot: createAdminRootResolver(options.kernel),
  });
  return { authentication, operations, revocation, lifecycleRevocation, sessionManagement, user };
}

export function createClientAdmissionManagement(
  options: {
    db: Database;
    adminClientCodes: readonly string[];
    invalidation: { invalidateClient: ClientSsoServiceDeps["invalidateRuntimeSnapshot"] };
    logger: AfterCommitLoggerPort;
  },
  uow = createSourceUnitOfWork(options.db, options.logger),
) {
  return createClientAdmissionService({
    client: createClientAdmissionRepository(options.db),
    evaluate: createApplicationAdmissionEvaluator(options.db).evaluate,
    validateFilter(input) {
      const parsed = UserDocumentFilterSchema.safeParse(input);
      return parsed.success ? parsed.data : undefined;
    },
    adminClientCodes: options.adminClientCodes,
    invalidateRuntimeSnapshot: options.invalidation.invalidateClient,
    uow,
  });
}

export function createClientSsoManagement(
  options: {
    db: Database;
    logger: AfterCommitLoggerPort;
    invalidation: { invalidateClient: ClientSsoServiceDeps["invalidateRuntimeSnapshot"] };
    sessionTermination?: ClientSsoServiceDeps["sessionTermination"];
  },
  uow = createSourceUnitOfWork(options.db, options.logger),
) {
  return createClientSsoService({
    sessionTermination: options.sessionTermination,
    client: createClientSsoRepository(options.db),
    uow,
    invalidateRuntimeSnapshot: options.invalidation.invalidateClient,
  });
}

function createClientSsoDualInvalidation(db: DbClient, clientCache: ClientCacheInvalidationRuntime) {
  const genericClients = createClientRepository(db);

  async function invalidateGenericClient(clientCode: string) {
    const client = await genericClients.getAnyClientByCode(clientCode);
    if (client) await clientCache.invalidateClient(client);
  }

  return {
    async invalidateClient(clientCode: string) {
      await Promise.all([clientCache.invalidateRuntimeSnapshot(clientCode), invalidateGenericClient(clientCode)]);
    },
  };
}

function createClientSsoDualCacheManagement(
  options: {
    db: Database;
    clientCache: ClientCacheInvalidationRuntime;
    logger: AfterCommitLoggerPort;
    sessionTermination?: ClientSsoServiceDeps["sessionTermination"];
  },
  uow = createSourceUnitOfWork(options.db, options.logger),
) {
  return createClientSsoManagement(
    {
      db: options.db,
      logger: options.logger,
      sessionTermination: options.sessionTermination,
      invalidation: createClientSsoDualInvalidation(options.db, options.clientCache),
    },
    uow,
  );
}

export function createClientSsoSnapshotManagement(
  options: {
    db: Database;
    clientCache?: ClientCacheInvalidationRuntime;
    redis: ClientSnapshotRedis;
    ttlSeconds?: number;
    logger: AfterCommitLoggerPort;
    sessionTermination?: ClientSsoServiceDeps["sessionTermination"];
  },
  uow = createSourceUnitOfWork(options.db, options.logger),
) {
  const { db, redis, logger } = options;
  const clientCache = options.clientCache ?? createClientCacheInvalidationRuntime({ redis, logger });
  return {
    management: createClientSsoDualCacheManagement(
      {
        db,
        clientCache,
        logger,
        sessionTermination: options.sessionTermination,
      },
      uow,
    ),
    snapshots: createClientSnapshotRuntime({ db, redis, logger, ttlSeconds: options.ttlSeconds }),
  };
}

export function createAdminApiRepositories(client: DbClient) {
  return {
    audit: createAuditRepository(client),
    client: createClientRepository(client),
    customAttribute: createCustomAttributeRepository(client),
    employment: createEmploymentRepository(client),
    organization: createOrganizationRepository(client),
    organizationResponsibility: createOrganizationResponsibilityRepository(client),
    position: createPositionRepository(client),
    role: createRoleRepository(client),
    user: createUserFacts(client),
  };
}

export type AdminApiRepositories = ReturnType<typeof createAdminApiRepositories>;

export function createAdminSourceCommandDependencies(options: {
  db: Database;
  logger: AfterCommitLoggerPort;
  jobProducer: Parameters<typeof createUserDocumentRecorder>[0]["jobProducer"];
  clock: Parameters<typeof createUserDocumentRecorder>[0]["clock"];
}): AdminSourceCommandDeps {
  const { db, logger, jobProducer, clock } = options;
  return {
    clock,
    uow: createSourceUnitOfWork(db, logger),
    recordUserDocumentChanges: createUserDocumentRecorder({ jobProducer, clock }),
  };
}

export function createAdminDirectoryCommandDependencies(
  options: Parameters<typeof createAdminSourceCommandDependencies>[0] & {
    organizationDocumentJobProducer: Pick<OrganizationDocumentJobProducer, "enqueueOutboxEntries">;
  },
) {
  return {
    ...createAdminSourceCommandDependencies(options),
    recordOrganizationDocumentChanges: createOrganizationDocumentRecorder({
      jobProducer: options.organizationDocumentJobProducer,
      clock: options.clock,
    }),
  };
}

export function createAdminApiCommands(
  options: Parameters<typeof createAdminEmploymentCommands>[0],
  bindResignation?: Parameters<typeof createAdminEmploymentCommands>[1],
) {
  return {
    employment: createAdminEmploymentCommands(options, bindResignation),
    organizationResponsibility: createOrganizationResponsibilityAdminCommands(options.source),
  };
}

export type AdminApiCommands = ReturnType<typeof createAdminApiCommands>;

interface CreateAdminApiServicesOptions {
  db: Database;
  auditService: AuditLogWriter;
  roleAssignmentResolver: RoleAssignmentResolver;
  runtime: AdminApiRuntimePorts;
  repositories: AdminApiRepositories;
  session: AdminApiSession;
  source: ReturnType<typeof createAdminDirectoryCommandDependencies>;
}

function createAdminApiServices(options: CreateAdminApiServicesOptions) {
  const { roleAssignmentResolver, runtime, repositories, session, source } = options;
  const rootSecurity = createRootSecurityComposition(
    {
      kernel: session.kernel,
      store: session.subjectAccess,
      config: { allowedClientCodes: runtime.config.auth.adminClientCodes },
      sessions: {
        audit: options.auditService,
        loginRestrictions: session.loginRestriction,
        logger: runtime.logger,
        users: repositories.user,
      },
      user: {
        userRepository: repositories.user,
        customAttributeDefinitions: repositories.customAttribute,
        employmentRepository: repositories.employment,
        roleAssignmentResolver,
        roleRepository: repositories.role,
        passwordHasher: runtime.passwordHasher,
        random: runtime.random,
        invalidateSubjectAccess: session.subjectAccess.invalidate,
        uow: source.uow,
        recordUserDocumentChanges: source.recordUserDocumentChanges,
      },
    },
    session.runtime,
  );

  const { management: clientSso, snapshots: clientSnapshots } = createClientSsoSnapshotManagement(
    {
      db: options.db,
      clientCache: runtime.clientCache,
      redis: runtime.redis,
      ttlSeconds: runtime.config.clientCacheTtlSeconds,
      logger: runtime.logger,
      sessionTermination: {
        async revokeClientSessions(clientCode) {
          const result = await rootSecurity.revocation.revokeClientSessions(clientCode);
          if (result.unfinished.length > 0) throw new Error("Client session termination was not confirmed");
          return result;
        },
      },
    },
    source.uow,
  );
  const clientService = createClientAdmin({
    clientRepository: repositories.client,
    invalidateClient: runtime.clientCache.invalidateClient,
    invalidateUpdatedClient: runtime.clientCache.invalidateUpdatedClient,
    invalidateRuntimeSnapshot: runtime.clientCache.invalidateRuntimeSnapshot,
    saveClientDetails: clientSso.save,
    deleteClient: clientSso.deleteClient,
    uow: source.uow,
  });

  const organizationResponsibilityService = createOrganizationResponsibilityService({
    repository: repositories.organizationResponsibility,
  });

  const employmentService = createEmploymentService({
    employmentRepository: repositories.employment,
    roleAssignmentResolver,
    roleRepository: repositories.role,
  });
  const { invalidateSection } = createSystemConfigCacheInvalidation({ redis: runtime.redis, logger: runtime.logger });

  return {
    delegation: createDelegationService({
      db: options.db,
      recordAudit: async (tx, event) => {
        await createAdminAuditWriter(createAuditWriterRepository(tx)).recordAuditLog(event);
      },
    }),
    client: clientService,
    clientAdmission: createClientAdmissionManagement(
      {
        db: options.db,
        adminClientCodes: runtime.config.auth.adminClientCodes,
        invalidation: { invalidateClient: runtime.clientCache.invalidateRuntimeSnapshot },
        logger: runtime.logger,
      },
      source.uow,
    ),
    clientSso,
    clientSnapshots,
    customAttribute: createCustomAttributeAdmin(source, repositories.customAttribute),
    employment: employmentService,
    organization: createOrganizationAdmin({
      ...source,
      organizationRepository: repositories.organization,
      customAttributeDefinitions: repositories.customAttribute,
      responsibilityReader: repositories.organizationResponsibility,
    }),
    organizationResponsibility: organizationResponsibilityService,
    position: createPositionAdmin(source, {
      positionRepository: repositories.position,
      customAttributeDefinitions: repositories.customAttribute,
    }),
    role: createRoleAdmin(source, repositories.role),
    rootSecurity,
    sessionManagement: rootSecurity.sessionManagement,
    systemConfig: createSystemConfigAdmin({ db: options.db, uow: source.uow, clock: runtime.clock, invalidateSection }),
    user: rootSecurity.user,
  };
}

type AdminApiServices = ReturnType<typeof createAdminApiServices>;

interface CreateAdminApiRoutesOptions {
  auditService: AdminAuditService;
  runtime: AdminApiRuntimePorts;
  services: AdminApiServices;
  useCases: AdminApiCommands;
  verifyDatabase: () => Promise<unknown>;
}

export function createAdminApiRouteComposition(options: CreateAdminApiRoutesOptions) {
  const { auditService, runtime, services, useCases } = options;

  const authorizationAdapter = createAdminAuthorizationAdapter();
  const delegationAdapter = createDelegationAdapter({ delegationService: services.delegation });
  const auditAdapter = createAuditAdapter({ auditService });
  const clientAdapter = createClientAdapter({ clientService: services.client });
  const employmentAdapter = createEmploymentAdapter({
    changeEmploymentAvailability: useCases.employment.changeEmploymentAvailability,
    createEmployment: useCases.employment.createEmployment,
    endEmployment: useCases.employment.endEmployment,
    employmentService: services.employment,
    managePrimaryEmployment: useCases.employment.managePrimaryEmployment,
    resignUser: useCases.employment.resignUser,
    transferEmployment: useCases.employment.transferEmployment,
    updateEmployment: useCases.employment.updateEmployment,
  });
  const organizationAdapter = createOrganizationAdapter({
    organizationService: services.organization,
  });
  const organizationResponsibilityAdapter = createOrganizationResponsibilityAdapter({
    createAssignment: useCases.organizationResponsibility.createAssignment,
    manageAssignmentLifecycle: useCases.organizationResponsibility.manageAssignmentLifecycle,
    typeCommands: useCases.organizationResponsibility,
    service: services.organizationResponsibility,
  });
  const positionAdapter = createPositionAdapter({
    positionService: services.position,
  });
  const roleAdapter = createRoleAdapter({ roleService: services.role });
  const sessionManagementAdapter = createSessionManagementAdapter({
    sessionManagementService: services.sessionManagement,
  });
  const userAdapter = createUserAdapter({
    random: runtime.random,
    userService: services.user,
  });

  const clientAdmissionAdapter = createClientAdmissionAdapter(services.clientAdmission);
  const clientSsoAdapter = createClientSsoAdapter(services.clientSso);
  const customAttributeAdapter = createCustomAttributeAdapter(services.customAttribute);
  const adminRouter = createAdminRouter({
    delegation: delegationAdapter.delegationAdminRouter,
    clientAdmission: clientAdmissionAdapter.trpc,
    clientSso: clientSsoAdapter.trpc,
    customAttribute: customAttributeAdapter.trpc,
    authorization: authorizationAdapter.authorizationAdminRouter,
    audit: auditAdapter.auditAdminRouter,
    client: clientAdapter.clientAdminRouter,
    employment: employmentAdapter.employmentAdminRouter,
    organization: organizationAdapter.organizationAdminRouter,
    organizationResponsibility: organizationResponsibilityAdapter.organizationResponsibilityAdminRouter,
    position: positionAdapter.positionAdminRouter,
    role: roleAdapter.roleAdminRouter,
    sessionManagement: sessionManagementAdapter.sessionManagementAdminRouter,
    systemConfig: createSystemConfigAdapter(services.systemConfig),
    user: userAdapter.userAdminRouter,
  });
  const appRouter = createAppRouter(adminRouter);

  const health = createRouter();
  health.get("/ready", async (c) => {
    try {
      await Promise.all([runtime.redis.ping(), options.verifyDatabase()]);
      return c.json({ status: "ok" }, OK);
    } catch {
      return c.json({ status: "unavailable" }, SERVICE_UNAVAILABLE);
    }
  });

  const routes: CreateAppOptions["routes"] = {
    "./src/routes/health/health.index.ts": { default: health },
    "./src/routes/trpc/trpc.index.ts": { default: createTrpcRoute(appRouter) },
  };

  return {
    appRouter,
    trpcOperationSurface: createAdminTrpcOperationSurface(appRouter),
    routes,
  };
}
