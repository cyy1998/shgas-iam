import { createLoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import { createRedisLoginRestrictionStore } from "@backend/identity/login-restriction/redis-login-restriction-store";
import { createSessionKernel } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { createSubjectAccessOperations, requireSubjectAccessOperation } from "@backend/identity/subject-access";
import { createSubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import { createRedisSubjectAccessBarrier } from "@backend/identity/subject-access/redis";
import { createSubjectAccessSessionRevocation } from "@backend/identity/subject-access/session-kernel";
import type { DbClient } from "@backend/platform/db";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import type { AdminApiRuntimePorts } from "../runtime/types";
import { createAdminLifecycleRevocation } from "./session-lifecycle";

export interface CreateAdminApiSessionOptions {
  runtime: AdminApiRuntimePorts;
  db: DbClient;
}

export function createAdminApiSession(options: CreateAdminApiSessionOptions) {
  const loginRestriction = createLoginRestriction({
    clock: options.runtime.clock,
    random: options.runtime.random,
    store: createRedisLoginRestrictionStore({
      redis: options.runtime.redis,
    }),
  });
  const subjectAccess = createRedisSubjectAccessBarrier(options.runtime);
  const sessionKernel = createSessionKernel<SubjectAccessOperation>({
    redis: options.runtime.redis,
    ...options.runtime.config.sessionKernel,
    assertOperationActive: requireSubjectAccessOperation,
  });
  let subjectAccessOperations: ReturnType<typeof createSubjectAccessOperations>;
  const unifiedRevocation = createSubjectAccessSessionRevocation(sessionKernel, {
    run: (callback) => subjectAccessOperations.run(callback),
  });
  subjectAccessOperations = createSubjectAccessOperations({
    barrier: subjectAccess,
    revocation: unifiedRevocation,
  });
  const revocation = createAdminLifecycleRevocation(unifiedRevocation, options.runtime.logger);
  const subjectAccessLifecycle = createSubjectAccessLifecycle({
    barrier: subjectAccess,
    logger: options.runtime.logger,
    random: options.runtime.random,
    transitionIntent: createSubjectAccessTransitionRepository(options.db),
  });

  return {
    kernel: sessionKernel,
    unifiedRevocation,
    subjectAccessOperations,
    loginRestriction,
    revocation,
    subjectAccess,
    subjectAccessLifecycle,
  };
}

export type AdminApiSession = ReturnType<typeof createAdminApiSession>;
