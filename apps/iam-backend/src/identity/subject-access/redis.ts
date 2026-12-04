import { type CreateSubjectAccessBarrierOptions, createSubjectAccessBarrier } from "./barrier";
import { createRedisSubjectAccessStore, type SubjectAccessRedis } from "./storage/redis-store";

export type {
  CreateSubjectAccessBootstrapOptions,
  SubjectAccessBootstrap,
  SubjectAccessBootstrapRedis,
} from "./recovery/bootstrap";
export { createSubjectAccessBootstrap } from "./recovery/bootstrap";
export type {
  CreateRedisSubjectAccessStoreOptions,
  SubjectAccessRedis,
} from "./storage/redis-store";
export {
  createRedisSubjectAccessStore,
  SUBJECT_ACCESS_REDIS_KEY_PREFIX,
} from "./storage/redis-store";

export function createRedisSubjectAccessBarrier(
  options: Pick<CreateSubjectAccessBarrierOptions, "clock" | "random"> & { redis: SubjectAccessRedis },
) {
  return createSubjectAccessBarrier({
    clock: options.clock,
    random: options.random,
    store: createRedisSubjectAccessStore({ redis: options.redis }),
  });
}
