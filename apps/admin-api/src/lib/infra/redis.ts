import env from "@admin-api/runtime-env";
import { createOwnedRedisClient } from "@iam/runtime/redis/connection";

const redis = createOwnedRedisClient(env.redis);

export default redis;
