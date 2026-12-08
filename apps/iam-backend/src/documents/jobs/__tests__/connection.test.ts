import { expect, test } from "bun:test";
import { redisUrlString } from "@backend/platform/runtime/redis/config";
import { createBullMqConnection, createBullMqConnectionOptions } from "../connection";

test("passes TLS to BullMQ without a finite retry budget on blocking connections", () => {
  const config = redisUrlString().parse("rediss://cache.local:6380/3");
  const connection = createBullMqConnection(config, { lazyConnect: true });
  try {
    expect(connection.options).toMatchObject({ tls: {}, db: 3, maxRetriesPerRequest: null });
    expect(createBullMqConnectionOptions(config)).toMatchObject({
      tls: {},
      db: 3,
      maxRetriesPerRequest: null,
    });
  } finally {
    connection.disconnect();
  }
});
