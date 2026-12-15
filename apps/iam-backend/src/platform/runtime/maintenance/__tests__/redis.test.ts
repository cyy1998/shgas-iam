import { expect, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import { createMaintenanceRedis } from "../redis";

test("维护客户端不会在显式连接前排队，也不会在取消后重新连接", async () => {
  const controller = new AbortController();
  const connection = createMaintenanceRedis(
    { host: "127.0.0.1", port: 1, db: 0, commandTimeout: 100 },
    controller.signal,
  );
  try {
    expect(connection.redis.status).toBe("wait");
    controller.abort(new Error("deadline"));
    const failure = await captureRejection(connection.connect());
    expect(failure).toBe(controller.signal.reason);
    expect(await captureRejection(connection.redis.del("test-key"))).toBeInstanceOf(Error);
  } finally {
    connection.close();
  }
});
