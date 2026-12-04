import { randomUUID } from "node:crypto";
import { createSubjectAccessBarrier } from "@backend/identity/subject-access";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@backend/identity/subject-access/redis";

export function createDocumentSubjectAccess(runtime: {
  clock: Parameters<typeof createSubjectAccessBarrier>[0]["clock"];
  redis: Parameters<typeof createRedisSubjectAccessStore>[0]["redis"] &
    Parameters<typeof createSubjectAccessBootstrap>[0]["redis"];
}) {
  const store = createRedisSubjectAccessStore({
    redis: runtime.redis,
  });
  const barrier = createSubjectAccessBarrier({
    clock: runtime.clock,
    random: { uuid: randomUUID },
    store,
  });
  const bootstrap = createSubjectAccessBootstrap({
    redis: runtime.redis,
    random: { uuid: randomUUID },
  });
  return { barrier, bootstrap, store };
}
