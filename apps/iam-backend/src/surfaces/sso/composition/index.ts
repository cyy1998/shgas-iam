import { randomUUID } from "node:crypto";
import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import {
  createSubjectFactsLoggerObservability,
  createSubjectFactsReader,
  createSubjectFactsRedisCache,
} from "@backend/documents/core/user/subject-facts";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import { createClientSecretAuthenticator } from "@backend/identity/client-snapshot/credentials";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessBarrier,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { createRedisSubjectAccessStore } from "@backend/identity/subject-access/redis";
import { createSubjectAccessRuntime } from "@backend/identity/subject-access/session-kernel";
import { createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import { createClientSnapshotRepository } from "@backend/platform/db/client-snapshot";
import { relations } from "@backend/platform/db/relations";
import type { CreateAppOptions } from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { createCustomSsoClientAuthRateLimiter } from "@backend/protocols/custom-sso/client-auth-rate-limit";
import { createOidcClientAuthRateLimiter } from "@backend/protocols/oidc/client-auth-rate-limit";
import { createOidcSigningKeys, OidcSigningKeyConfigurationError } from "@backend/protocols/oidc/signing";
import { OK, SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Context } from "hono";
import postgres from "postgres";
import { type Env, parseSsoApiEnv } from "../env";
import { createCustomSsoComposition } from "./custom-sso";
import { createOidcComposition } from "./oidc";

function createSsoApiSigning(config: Env["oidc"]) {
  try {
    return createOidcSigningKeys(config);
  } catch (error) {
    if (!(error instanceof OidcSigningKeyConfigurationError)) throw error;
    const variable =
      error.slot === "current" ? "IAM_SSO_API_OIDC_CURRENT_JWK_JSON" : "IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON";
    throw new Error(`Invalid SSO API configuration: ${variable} ${error.message}`);
  }
}

export async function createSsoApiComposition(options: { env?: Env; logger?: ReturnType<typeof createLogger> } = {}) {
  const env = options.env ?? parseSsoApiEnv();
  const logger =
    options.logger ??
    createLogger({
      nodeEnv: env.nodeEnv,
      logLevel: env.log.level,
      logFormat: env.log.format,
      sourceApp: LoggerSourceApp.SsoApi,
    });
  const signing = createSsoApiSigning(env.oidc);
  const pg = postgres(env.databaseUrl);
  const db = drizzle({ client: pg, relations });
  const redis = createOwnedRedisClient(env.redis);
  async function close() {
    redis.disconnect();
    await pg.end({ timeout: 5 });
  }

  try {
    const kernel = createSessionKernel<SubjectAccessOperation>({
      redis,
      ...env.sessionKernel,
      assertOperationActive: requireSubjectAccessOperation,
    });
    const { operations } = createSubjectAccessRuntime(
      kernel,
      createSubjectAccessBarrier({
        clock: { nowDate: () => new Date() },
        random: { uuid: randomUUID },
        store: createRedisSubjectAccessStore({ redis }),
      }),
    );
    const subjectFacts = createSubjectFactsReader({
      db,
      cache: createSubjectFactsRedisCache(redis),
      observability: createSubjectFactsLoggerObservability(logger),
    });
    const clientRepository = createClientSnapshotRepository(db);
    const snapshots = createClientSnapshots({ redis, source: clientRepository });
    const credentials = createClientSecretAuthenticator(snapshots.credential);
    const admission = createApplicationAdmissionEvaluator(db);
    const audit = createAuditLogWriter({ sourceApp: "sso-api", auditRepository: createAuditRepository(db) });

    const shared = { kernel, clients: snapshots.client, admission, redis };
    const transport = {
      operations,
      subjectFacts,
      logger,
      loginEndpoint: env.sso.loginEndpoint,
    };
    const customSso = createCustomSsoComposition({
      ...transport,
      listEnabledSsoRedirectTargets: clientRepository.listEnabledSsoRedirectTargets,
      authorization: {
        ...shared,
        namespace: env.sessionKernel.namespace,
        codeTtlSeconds: env.customSso.authCodeTtlSeconds,
        continuationTtlSeconds: env.customSso.continuationTtlSeconds,
      },
      access: {
        credentials,
        tokenTtlSeconds: env.customSso.tokenTtlSeconds,
        business: { audit, logger },
        managed: { audit, logger },
      },
      endpoints: {
        authorizationEndpoint: env.sso.authorizationEndpoint,
        logoutEndpoint: env.sso.logoutEndpoint,
        thirdPartyOAEndpoint: env.sso.thirdPartyOAEndpoint,
        ssoOrigin: env.sso.origin,
      },
      retryAfterSeconds: env.customSso.projectionRetryAfterSeconds,
      clientAuthRateLimiter: createCustomSsoClientAuthRateLimiter({ redis, namespace: env.sessionKernel.namespace }),
      trustProxy: env.oidc.trustProxy,
    });
    const oidc = createOidcComposition({
      ...transport,
      authorization: {
        ...shared,
        namespace: env.oidc.namespace,
        codeTtlSeconds: env.oidc.authorizationCodeTtlSeconds,
        continuationTtlSeconds: env.oidc.continuationTtlSeconds,
      },
      issuer: `${env.sso.origin}/oidc`,
      secureCookies: env.oidc.cookieSecure,
      trustProxy: env.oidc.trustProxy,
      clientAuthRateLimiter: createOidcClientAuthRateLimiter({ redis, namespace: env.oidc.namespace }),
      tokens: { credentials, signing, tokenTtlSeconds: env.oidc.tokenTtlSeconds },
      logout: { verification: signing, confirmationTtlSeconds: env.oidc.logoutConfirmationTtlSeconds },
    });

    const health = createRouter();
    const redisHealth = async (c: Context) => {
      try {
        await redis.ping();
        return c.json({ status: "ok" }, OK);
      } catch {
        return c.json({ status: "unavailable" }, SERVICE_UNAVAILABLE);
      }
    };
    health.get("/health", redisHealth);
    health.get("/oidc/health", redisHealth);
    health.get("/ready", async (c) => {
      try {
        await Promise.all([redis.ping(), db.execute(sql`SELECT 1`)]);
        return c.json({ status: "ok" }, OK);
      } catch {
        return c.json({ status: "unavailable" }, SERVICE_UNAVAILABLE);
      }
    });
    const routes: CreateAppOptions["routes"] = {
      "./src/routes/health/health.index.ts": { default: health },
      "./src/routes/sso/sso.index.ts": { default: customSso.router },
      "./src/routes/oidc/oidc.index.ts": { default: oidc.router },
    };
    return { env, logger, routes, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "SSO API startup and cleanup failed");
    }
    throw error;
  }
}
