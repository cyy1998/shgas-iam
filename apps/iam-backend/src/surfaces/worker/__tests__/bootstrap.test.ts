import { expect, mock, spyOn, test } from "bun:test";
import { createDatabasePool } from "@backend/platform/db";
import { signingKeys } from "@backend/protocols/oidc/testing/signing";
import { captureRejection } from "@iam/test-support/assertions";
import { Queue } from "bullmq";
import Redis from "ioredis";
import pino from "pino";
import { createWorkerComposition } from "../bootstrap";
import { parseWorkerEnv } from "../env";
import { workerModuleFactories } from "../modules/registry";

const logout = "oidc-backchannel-logout";
const user = "user-document";
const organization = "organization-document";
const signingKey = signingKeys();

function workerOptions(consumers: string, dashboard = "disabled") {
  const env = parseWorkerEnv({
    IAM_WORKER_DATABASE_URL: "postgresql://iam:password@localhost/iam",
    IAM_WORKER_REDIS_URL: "redis://localhost:6379/0",
    IAM_WORKER_ENABLED_MODULES: consumers === "default" ? undefined : consumers,
    IAM_WORKER_OIDC_CURRENT_JWK_JSON: consumers === "default" || consumers === logout ? signingKey : undefined,
    IAM_WORKER_HTTP_ENABLED: "false",
    IAM_WORKER_BULL_BOARD_ENABLED: String(dashboard !== "disabled"),
    IAM_WORKER_BULL_BOARD_QUEUES: dashboard === "disabled" || dashboard === "default" ? undefined : dashboard,
    IAM_WORKER_EMPLOYMENT_SWEEP_ENABLED: consumers === "default" || consumers.includes(user) ? "false" : undefined,
  });
  const database = createDatabasePool(env.databaseUrl, env.dbPool, "test-worker");
  return { env, database, logger: pino({ level: "silent" }) };
}

function workerModule(key: string, closed: string[]) {
  const queue = { name: key, metaValues: { version: "bullmq-test" } };
  return {
    queueRegistrations: key === logout ? [] : [{ moduleKey: key, queueName: key, queue }],
    startConsumers: mock(async () => {}),
    close: mock(async () => {
      closed.push(key);
    }),
  };
}

const selections = [
  { consumers: logout, dashboard: "disabled", started: [logout], queues: [] },
  { consumers: "none", dashboard: "disabled", started: [], queues: [] },
  { consumers: "none", dashboard: "default", started: [], queues: [user, organization] },
  { consumers: "none", dashboard: logout, started: [], queues: [] },
  { consumers: user, dashboard: organization, started: [user], queues: [organization] },
  { consumers: organization, dashboard: "none", started: [organization], queues: [] },
  { consumers: user, dashboard: `${user},${user}`, started: [user], queues: [user] },
  { consumers: "default", dashboard: "all", started: [logout, user, organization], queues: [user, organization] },
];

test.each(selections)(
  "constructs resources for consumers=$consumers and dashboard=$dashboard",
  async ({ consumers, dashboard, started, queues }) => {
    const options = workerOptions(consumers, dashboard);
    const closed: string[] = [];
    const modules = {
      [logout]: workerModule(logout, closed),
      [user]: workerModule(user, closed),
      [organization]: workerModule(organization, closed),
    };
    using createLogout = spyOn(workerModuleFactories, logout).mockReturnValue(modules[logout]);
    using createUser = spyOn(workerModuleFactories, user).mockReturnValue(modules[user]);
    using createOrganization = spyOn(workerModuleFactories, organization).mockReturnValue(modules[organization]);
    using _connect = spyOn(Redis.prototype, "connect").mockResolvedValue(undefined);
    using disconnect = spyOn(Redis.prototype, "disconnect");
    using closeDatabase = spyOn(options.database, "close");
    using execute = spyOn(options.database.db, "execute").mockImplementation(() => {
      throw new Error("database unavailable");
    });
    const worker = await createWorkerComposition(options);
    try {
      for (const [key, create] of [
        [logout, createLogout],
        [user, createUser],
        [organization, createOrganization],
      ] as const) {
        expect(create).toHaveBeenCalledTimes(started.includes(key) || queues.includes(key) ? 1 : 0);
        expect(modules[key].startConsumers).toHaveBeenCalledTimes(started.includes(key) ? 1 : 0);
      }
      expect(worker.dashboardQueues.map((queue) => queue.moduleKey)).toEqual(queues);
      expect(execute).toHaveBeenCalledTimes(started.length > 0 ? 1 : 0);
      const health = await worker.httpApp.request("/healthz");
      expect(health.status).toBe(503);
      expect(await health.json()).toMatchObject({
        enabledModules: started,
        dashboardOnly: started.length === 0 && dashboard !== "disabled",
        modulesStarted: true,
      });
    } finally {
      await Promise.all([worker.shutdown("SIGINT"), worker.shutdown("SIGTERM")]);
    }
    expect(closed).toEqual([...new Set([...started, ...queues])].reverse());
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(closeDatabase).toHaveBeenCalledTimes(1);
  },
);

test.each(["factory", "consumer"])("closes acquired resources when a %s fails", async (stage) => {
  const options = workerOptions([user, organization].join(","));
  const closed: string[] = [];
  const first = workerModule(user, closed);
  const second = workerModule(organization, closed);
  const failure = new Error("startup failed");
  using _createUser = spyOn(workerModuleFactories, user).mockReturnValue(first);
  using _createOrganization = spyOn(workerModuleFactories, organization).mockImplementation(() => {
    if (stage === "factory") throw failure;
    return second;
  });
  second.startConsumers.mockRejectedValue(failure);
  using _connect = spyOn(Redis.prototype, "connect").mockResolvedValue(undefined);
  using disconnect = spyOn(Redis.prototype, "disconnect");
  using closeDatabase = spyOn(options.database, "close");
  expect(await captureRejection(createWorkerComposition(options))).toBe(failure);
  expect(closed).toEqual(stage === "factory" ? [user] : [organization, user]);
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(closeDatabase).toHaveBeenCalledTimes(1);
});

test("shutdown attempts all resources once and reports failures in reverse acquisition order", async () => {
  const options = workerOptions("none", "all");
  const userFailure = new Error("user close failed");
  const organizationFailure = new Error("organization close failed");
  const first = workerModule(user, []);
  const second = workerModule(organization, []);
  first.close.mockRejectedValue(userFailure);
  second.close.mockRejectedValue(organizationFailure);
  using _createUser = spyOn(workerModuleFactories, user).mockReturnValue(first);
  using _createOrganization = spyOn(workerModuleFactories, organization).mockReturnValue(second);
  using _connect = spyOn(Redis.prototype, "connect").mockResolvedValue(undefined);
  using disconnect = spyOn(Redis.prototype, "disconnect");
  using closeDatabase = spyOn(options.database, "close");
  const worker = await createWorkerComposition(options);
  const shutdown = worker.shutdown("SIGINT");
  expect(worker.shutdown("SIGTERM")).toBe(shutdown);
  expect(await captureRejection(shutdown)).toMatchObject({ errors: [organizationFailure, userFailure] });
  expect(first.close).toHaveBeenCalledTimes(1);
  expect(second.close).toHaveBeenCalledTimes(1);
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(closeDatabase).toHaveBeenCalledTimes(1);
});

test("a dashboard-only worker opens and closes just the selected BullMQ queue", async () => {
  const options = workerOptions("none", organization);
  using close = spyOn(Queue.prototype, "close");
  using _connect = spyOn(Redis.prototype, "connect").mockResolvedValue(undefined);
  const worker = await createWorkerComposition(options);
  try {
    expect(worker.dashboardQueues).toMatchObject([{ moduleKey: organization, queue: expect.any(Queue) }]);
  } finally {
    await worker.shutdown("SIGTERM");
  }
  expect(close).toHaveBeenCalledTimes(1);
});
