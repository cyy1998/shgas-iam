import { GenericClientRuntimeDtoSchema, toGenericClientRuntimeDto } from "@backend/directory/domain/client";
import { createSubjectFactsReader, createSubjectFactsRedisCache } from "@backend/documents/core/user";
import { createUserDocumentQueryService } from "@backend/documents/core/user/query";
import { createSubjectFactsLoggerObservability } from "@backend/documents/core/user/subject-facts";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import { createClientSecretAuthenticator } from "@backend/identity/client-snapshot/credentials";
import { createGenericClientCache } from "@backend/identity/client-snapshot/generic-cache";
import { createLoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import { createRedisLoginRestrictionStore } from "@backend/identity/login-restriction/redis-login-restriction-store";
import { createSessionKernel } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import {
  createSubjectAccessBarrier,
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
} from "@backend/identity/subject-access";
import { createSubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import { createRedisSubjectAccessStore } from "@backend/identity/subject-access/redis";
import { createSubjectAccessSessionRevocation } from "@backend/identity/subject-access/session-kernel";
import type { DbClient } from "@backend/platform/db";
import type { AuditLogWriter } from "@backend/platform/db/audit";
import { createClientSnapshotRepository, createGenericClientRepository } from "@backend/platform/db/client-snapshot";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAccountRecoveryService } from "@backend/surfaces/auth/services/account-recovery/account-recovery.service";
import { createRecoveryRateLimit } from "@backend/surfaces/auth/services/account-recovery/recovery-rate-limit.service";
import { createLoginCredentialParser } from "@backend/surfaces/auth/services/authentication/login-credential.parser";
import { createCapService } from "@backend/surfaces/auth/services/human-verification/cap.service";
import { createHumanRiskService } from "@backend/surfaces/auth/services/human-verification/human-risk.service";
import { createImageCaptchaService } from "@backend/surfaces/auth/services/human-verification/image-captcha.service";
import { isValidMobileNumber } from "@backend/surfaces/auth/services/mobile/mobile-number";
import { createSmsChallengeService } from "@backend/surfaces/auth/services/sms-challenge/sms-challenge.service";
import { createSmsSendRateLimit } from "@backend/surfaces/auth/services/sms-challenge/sms-send-rate-limit";
import { createUserService } from "@backend/surfaces/auth/services/user/user.service";
import { createUserMobileBinding } from "@backend/surfaces/auth/services/user/user-mobile-binding.helper";
import { createUserPasswordHelper } from "@backend/surfaces/auth/services/user/user-password.helper";
import type { AuthApiRepositories } from "../repositories";
import type { ApiRuntimePorts } from "../runtime";
import type { createAuthApiUnitOfWork } from "../tx";

type ApiUnitOfWork = ReturnType<typeof createAuthApiUnitOfWork>;

export interface CreateAuthApiServicesOptions {
  runtime: ApiRuntimePorts;
  repositories: AuthApiRepositories;
  auditLogWriter: AuditLogWriter;
  unitOfWork: ApiUnitOfWork;
  db: DbClient;
}

function createApiSubjectAccess(runtime: Pick<ApiRuntimePorts, "clock" | "random" | "redis">) {
  return createSubjectAccessBarrier({
    clock: runtime.clock,
    random: runtime.random,
    store: createRedisSubjectAccessStore({
      redis: runtime.redis,
    }),
  });
}

export function createAuthApiServices(options: CreateAuthApiServicesOptions) {
  const { runtime, repositories, auditLogWriter, unitOfWork, db } = options;

  const subjectAccess = createApiSubjectAccess(runtime);
  const sessionKernel = createSessionKernel<SubjectAccessOperation>({
    redis: runtime.redis,
    ...runtime.config.sessionKernel,
    assertOperationActive: (operation) => {
      requireSubjectAccessOperation(operation);
    },
  });
  const subjectAccessLifecycle = createSubjectAccessLifecycle({
    barrier: subjectAccess,
    logger: runtime.logger,
    random: runtime.random,
    transitionIntent: createSubjectAccessTransitionRepository(db),
  });
  let subjectAccessOperations: ReturnType<typeof createSubjectAccessOperations>;
  const sessionRevocation = createSubjectAccessSessionRevocation(sessionKernel, {
    run: (callback) => subjectAccessOperations.run(callback),
  });
  subjectAccessOperations = createSubjectAccessOperations({
    barrier: subjectAccess,
    revocation: sessionRevocation,
  });
  const subjectFacts = createSubjectFactsReader({
    db,
    cache: createSubjectFactsRedisCache(runtime.redis),
    observability: createSubjectFactsLoggerObservability(runtime.logger),
  });
  const clientService = createGenericClientCache({
    redis: runtime.redis,
    schema: GenericClientRuntimeDtoSchema,
    source: createGenericClientRepository(db, toGenericClientRuntimeDto),
  });
  const clientSnapshots = createClientSnapshots({
    redis: runtime.redis,
    source: createClientSnapshotRepository(db),
  });
  const credentials = createClientSecretAuthenticator(clientSnapshots.credential);

  const smsChallenge = createSmsChallengeService({
    redis: runtime.smsChallengeRedis,
    sender: runtime.integrations.sms,
    config: runtime.config.env.smsChallenge,
  });

  const humanRiskService = createHumanRiskService({
    redis: runtime.redis,
    config: {
      capEnabled: runtime.config.cap.enabled,
      windowSeconds: runtime.config.humanVerification.windowSeconds,
      loginFailureThreshold: runtime.config.humanVerification.loginFailureThreshold,
      lookupThreshold: runtime.config.humanVerification.lookupThreshold,
    },
  });

  const imageCaptcha = createImageCaptchaService({
    redis: runtime.redis,
    clock: runtime.clock,
    enabled: runtime.config.cap.enabled && runtime.config.humanVerification.imageCaptchaEnabled,
    secret: runtime.config.cap.secret,
  });
  const capService = createCapService({
    capClient: runtime.integrations.cap,
    imageCaptcha,
    redis: runtime.redis,
    logger: runtime.logger,
    riskService: humanRiskService,
    config: {
      capEnabled: runtime.config.cap.enabled,
      siteKey: runtime.config.cap.siteKey,
      secret: runtime.config.cap.secret,
      challengeTtlMs: runtime.config.cap.challengeTtlMs,
      tokenTtlSeconds: runtime.config.cap.tokenTtlSeconds,
    },
  });

  const userDocumentQuery = createUserDocumentQueryService({
    documentRepository: repositories.userDocument,
  });
  const userMobileBinding = createUserMobileBinding({
    userRepository: repositories.user,
    smsChallenge,
    checkValidPhoneNumber: isValidMobileNumber,
    redis: runtime.smsChallengeRedis,
    auditLogWriter,
  });

  const userPasswordHelper = createUserPasswordHelper({
    passwordHasher: runtime.passwordHasher,
  });

  const userService = createUserService({
    userRepository: repositories.user,
    documentQuery: userDocumentQuery,
    mobileBinding: userMobileBinding,
    passwordHelper: userPasswordHelper,
    sessionRevocation: {
      revokeUserSessions: async ({ reason, onlySubjectAccessTransitionId, subjectIdentifier }) =>
        await sessionRevocation.revokeUserSessions(
          {
            subjectId: subjectIdentifier,
          },
          reason,
          { onlySubjectAccessTransitionId },
        ),
    },
    subjectAccessLifecycle,
    uow: mapUnitOfWork(unitOfWork, (tx) => ({
      userRepository: tx.repositories.user,
      auditLogWriter: tx.auditLogWriter,
      subjectAccessMutation: tx.subjectAccessMutation,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });

  const accountRecoveryService = createAccountRecoveryService({
    userLookup: userService,
  });

  const loginRestriction = createLoginRestriction({
    clock: runtime.clock,
    random: runtime.random,
    store: createRedisLoginRestrictionStore({
      redis: runtime.redis,
    }),
  });

  const loginCredentialParser = createLoginCredentialParser({
    nonceStore: runtime.redis,
    config: {
      privateKeysByKid: runtime.config.loginCredential.privateKeysByKid,
      maxSkewMs: runtime.config.loginCredential.maxSkewMs,
      nonceTtlSeconds: runtime.config.loginCredential.nonceTtlSeconds,
    },
  });

  const services = {
    accountRecovery: accountRecoveryService,
    recoveryRateLimit: createRecoveryRateLimit(runtime.redis),
    recoverySessionRevocation: { revokeForPasswordReset: sessionRevocation.revokeForPasswordReset },
    cap: capService,
    imageCaptcha,
    client: clientService,
    subjectAccessOperations,
    humanRisk: humanRiskService,
    loginCredential: loginCredentialParser,
    loginRestriction,
    smsChallenge,
    smsSendRateLimit: createSmsSendRateLimit(runtime.smsChallengeRedis),
    subjectAccess,
    subjectAccessLifecycle,
    user: userService,
    userMobileBinding,
    userPassword: userPasswordHelper,
    userDocumentQuery,
  };
  return {
    ...services,
    sessionKernel,
    clientSnapshots,
    subjectFacts,
    credentials,
  };
}

export type ApiServices = ReturnType<typeof createAuthApiServices>;
