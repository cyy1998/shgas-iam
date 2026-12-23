import { expect, mock, spyOn, test } from "bun:test";
import * as jobs from "@backend/documents/jobs";
import * as consumersModule from "@backend/documents/jobs/worker";
import * as backchannel from "@backend/identity/backchannel-logout";
import { createDatabasePool } from "@backend/platform/db";
import { signingKeys } from "@backend/protocols/oidc/testing/signing";
import { captureRejection } from "@iam/test-support/assertions";
import Redis from "ioredis";
import { PgBoss } from "pg-boss";
import pino from "pino";
import { createWorkerComposition } from "../bootstrap";
import { parseWorkerEnv } from "../env";

const logout = "oidc-backchannel-logout";
const user = "user-document";
const organization = "organization-document";
const signingKey = signingKeys();

function workerOptions(consumers: string) {
  const env = parseWorkerEnv({
    IAM_WORKER_DATABASE_URL: "postgresql://iam:password@localhost/iam",
    IAM_WORKER_REDIS_URL: "redis://localhost:6379/0",
    IAM_WORKER_ENABLED_MODULES: consumers === "default" ? undefined : consumers,
    IAM_WORKER_OIDC_CURRENT_JWK_JSON: signingKey,
    IAM_WORKER_HTTP_ENABLED: "false",
    IAM_WORKER_EMPLOYMENT_SWEEP_ENABLED: "false",
    IAM_WORKER_USER_DOCUMENT_CONCURRENCY: "3",
    IAM_WORKER_USER_DOCUMENT_REBUILD_BATCH_SIZE: "25",
    IAM_WORKER_ORGANIZATION_DOCUMENT_CONCURRENCY: "5",
  });
  const database = createDatabasePool(env.databaseUrl, env.dbPool, "test-worker");
  return { env, database, logger: pino({ level: "silent" }) };
}

const selections = [
  { consumers: logout, started: [logout] },
  { consumers: "none", started: [] },
  { consumers: user, started: [user] },
  { consumers: organization, started: [organization] },
  { consumers: [user, user, organization].join(","), started: [user, organization] },
  { consumers: "default", started: [logout, user, organization] },
];

test.each(selections)("starts and closes only the selected modules for $consumers", async ({ consumers, started }) => {
  const options = workerOptions(consumers);
  const boss = new PgBoss(options.env.databaseUrl);
  const dispatcher = { start: mock(async () => {}), stop: mock(async () => {}), processBatchOnce: async () => 0 };
  using _logout = spyOn(backchannel, "createBackchannelLogoutDispatcher").mockReturnValue(dispatcher);
  using startQueue = spyOn(jobs, "startDocumentQueue").mockResolvedValue(boss);
  using startWorkers = spyOn(consumersModule, "startDocumentWorkers").mockResolvedValue(undefined);
  using stop = spyOn(boss, "stop").mockResolvedValue(undefined);
  using _connect = spyOn(Redis.prototype, "connect").mockResolvedValue(undefined);
  using _ping = spyOn(Redis.prototype, "ping").mockResolvedValue("PONG");
  using disconnect = spyOn(Redis.prototype, "disconnect");
  using closeDatabase = spyOn(options.database, "close");
  using execute = spyOn(options.database.db, "execute").mockImplementation(() => {
    throw new Error("database unavailable");
  });

  const worker = await createWorkerComposition(options);
  const documents = started.includes(user) || started.includes(organization);
  try {
    expect(dispatcher.start).toHaveBeenCalledTimes(started.includes(logout) ? 1 : 0);
    expect(startQueue).toHaveBeenCalledTimes(documents ? 1 : 0);
    expect(startWorkers).toHaveBeenCalledTimes(documents ? 1 : 0);
    if (documents) {
      expect(startQueue).toHaveBeenCalledWith({ databaseUrl: options.env.databaseUrl, logger: options.logger });
      const input = startWorkers.mock.calls[0]?.[0];
      if (!input) throw new Error("Missing document worker configuration");
      expect(input.boss).toBe(boss);
      expect(input.user).toEqual(started.includes(user) ? { concurrency: 3, rebuildBatchSize: 25 } : undefined);
      expect(input.organization).toEqual(started.includes(organization) ? { concurrency: 5 } : undefined);
      expect(input.subjectFactsRedis).toBeInstanceOf(Redis);
    }
    expect(execute).toHaveBeenCalledTimes(started.length > 0 ? 1 : 0);
    const health = await worker.httpApp.request("/healthz");
    expect(health.status).toBe(503);
    expect(await health.json()).toMatchObject({
      enabledModules: started,
      modulesStarted: true,
      dependencies: { db: "error", redis: "ok" },
    });
  } finally {
    await Promise.all([worker.shutdown("SIGINT"), worker.shutdown("SIGTERM")]);
  }
  expect(stop).toHaveBeenCalledTimes(documents ? 1 : 0);
  if (documents) expect(stop).toHaveBeenCalledWith({ graceful: true });
  expect(dispatcher.stop).toHaveBeenCalledTimes(started.includes(logout) ? 1 : 0);
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(closeDatabase).toHaveBeenCalledTimes(1);
});

test.each(["queue", "consumers"])("closes acquired resources when starting %s fails", async (stage) => {
  const options = workerOptions(user);
  const boss = new PgBoss(options.env.databaseUrl);
  const failure = new Error("startup failed");
  using startQueue = spyOn(jobs, "startDocumentQueue").mockResolvedValue(boss);
  if (stage === "queue") startQueue.mockRejectedValue(failure);
  using _workers = spyOn(consumersModule, "startDocumentWorkers").mockRejectedValue(failure);
  using stop = spyOn(boss, "stop").mockResolvedValue(undefined);
  using _connect = spyOn(Redis.prototype, "connect").mockResolvedValue(undefined);
  using disconnect = spyOn(Redis.prototype, "disconnect");
  using closeDatabase = spyOn(options.database, "close");
  expect(await captureRejection(createWorkerComposition(options))).toBe(failure);
  expect(stop).toHaveBeenCalledTimes(stage === "queue" ? 0 : 1);
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(closeDatabase).toHaveBeenCalledTimes(1);
});

test("shutdown drains the queue before closing its dependencies even on failure", async () => {
  const options = workerOptions(organization);
  const boss = new PgBoss(options.env.databaseUrl);
  const failure = new Error("queue close failed");
  using _queue = spyOn(jobs, "startDocumentQueue").mockResolvedValue(boss);
  using _workers = spyOn(consumersModule, "startDocumentWorkers").mockResolvedValue(undefined);
  using _connect = spyOn(Redis.prototype, "connect").mockResolvedValue(undefined);
  using _execute = spyOn(options.database.db, "execute").mockImplementation(() => {
    throw new Error("database unavailable");
  });
  using disconnect = spyOn(Redis.prototype, "disconnect");
  using closeDatabase = spyOn(options.database, "close");
  using stop = spyOn(boss, "stop").mockImplementation(async () => {
    expect(disconnect).not.toHaveBeenCalled();
    expect(closeDatabase).not.toHaveBeenCalled();
    throw failure;
  });
  const worker = await createWorkerComposition(options);
  const shutdown = worker.shutdown("SIGINT");
  expect(worker.shutdown("SIGTERM")).toBe(shutdown);
  expect(await captureRejection(shutdown)).toMatchObject({ errors: [failure] });
  expect(stop).toHaveBeenCalledTimes(1);
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(closeDatabase).toHaveBeenCalledTimes(1);
});
