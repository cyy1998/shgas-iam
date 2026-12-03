import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { UserStatus } from "@iam/contracts";
import { closeMaintenancePostgresInvocation, createMaintenancePostgresResources } from "@iam/db/maintenance";
import { users } from "@iam/db/schema";
import { useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { createSubjectFactsRedisCache, DocumentFactsCacheRecordSchema } from "@iam/documents/user";
import { createUserDocumentInvalidation } from "@iam/documents/user/producer";
import { createUserDocumentWorkerModule } from "@iam/jobs/documents/user";
import { createLogger, LoggerSourceApp } from "@iam/runtime/logger";
import { createSubjectAccessBarrier } from "@iam/subject-access";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@iam/subject-access/redis";
import { resetRedisTestDatabase, runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { spawnOwnedProcessTree, startProcess } from "@iam/test-support/process-smoke-harness";
import { createUnitOfWork } from "@iam/unit-of-work";
import { startDocumentRepairSchedule } from "@worker/composition/document-repair-schedule";
import type { DocumentRepairInvocation } from "@worker/env";
import { createWorkerRedisTestHarness } from "../support/redis-test-harness";
import { observeWorker, parseFixtureWorkerEnv, startWorker } from "../support/worker-composition.fixture";

const logger = createLogger({
  sourceApp: LoggerSourceApp.Worker,
  nodeEnv: "test",
  logLevel: "silent",
  logFormat: "json",
});

test("the production Worker repairs a lost Outbox wake, publishes Document and Facts, and restores Subject Access", async () => {
  await withFixture(async (fixture) => {
    const barrier = createSubjectAccessBarrier({
      clock: { nowDate: () => new Date() },
      random: { uuid: randomUUID },
      store: createRedisSubjectAccessStore({ redis: fixture.redis.writer }),
    });
    const transition = await barrier.beginBlocking(fixture.subject);
    await barrier.prepareRepair(transition, "enabled");
    const bootstrap = createSubjectAccessBootstrap({
      redis: fixture.redis.observer,
      random: { uuid: randomUUID },
    });
    const result = await observeWorker({
      label: "scheduled User Document repair production entry",
      start: () => fixture.startEntry(),

      timeoutMs: 15_000,

      probe: async () => {
        const document = await fixture.published();
        if (document?.document_name !== "Scheduled user" || document.post_publication_status !== "processed") return;
        const [access] = await bootstrap.inspectMany([fixture.subject]);
        return access?.status === "valid" &&
          access.record.state === "enabled" &&
          access.record.transitionId === transition.transitionId
          ? document
          : undefined;
      },
    });
    const storedFacts = await createSubjectFactsRedisCache(fixture.redis.observer).read(fixture.subject);
    const facts = storedFacts === null ? null : DocumentFactsCacheRecordSchema.parse(JSON.parse(storedFacts));
    const [access] = await bootstrap.inspectMany([fixture.subject]);
    const [outbox] = await fixture.pg.sql`SELECT status FROM user_document_outbox`;
    expect(result.document_name).toBe("Scheduled user");
    expect(outbox?.status).toBe("processed");
    expect(facts).toMatchObject({
      kind: "document",
      subjectIdentifier: fixture.subject,
      sourceVersion: result.source_version,
      facts: { profile: { name: "Scheduled user" } },
    });
    expect(access).toMatchObject({
      status: "valid",
      record: {
        state: "enabled",
        subjectIdentifier: fixture.subject,
        transitionId: transition.transitionId,
      },
    });
  }, "disabled");
}, 30_000);

for (const selection of [
  { name: "disabled", enabled: "false", modules: "user-document", dashboard: "false" },
  { name: "organization-only", enabled: "true", modules: "organization-document", dashboard: "false" },
  { name: "dashboard-only", enabled: "true", modules: "none", dashboard: "true" },
]) {
  test(`the production ${selection.name} Worker leaves User repair disabled`, async () => {
    await withFixture(async (fixture) => {
      let observingSince: number | undefined;
      let scheduleOutput = "";
      const result = await observeWorker({
        label: `${selection.name} Worker repair gate`,
        start() {
          return fixture.startEntry({
            IAM_WORKER_USER_DOCUMENT_REPAIR_ENABLED: selection.enabled,
            IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS: "100",
            IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS: "100",
            IAM_WORKER_ENABLED_MODULES: selection.modules,
            IAM_WORKER_BULL_BOARD_ENABLED: selection.dashboard,
          });
        },

        timeoutMs: 10_000,

        probe: async (output) => {
          scheduleOutput = output;
          observingSince ??= performance.now();
          const [outbox] = await fixture.pg.sql`SELECT status FROM user_document_outbox`;
          const published = await fixture.published();
          if (outbox?.status !== "pending" || published !== undefined)
            throw new Error("A disabled User repair scheduler processed durable work");
          // More than three configured intervals after the real Worker has started.
          return performance.now() - observingSince > 350 ? outbox : undefined;
        },
      });
      expect(result.status).toBe("pending");
      expect(scheduleOutput).not.toContain('"event":"user_document.repair.started"');
    });
  }, 20_000);
}

test("stopping a blocked repair child is bounded and preserves the active consumer's shared resources", async () => {
  await withFixture(async (fixture) => {
    const env = fixture.parsedEnv({
      IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS: "60000",
      IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS: "60000",
    });
    const consumer = createUserDocumentWorkerModule({
      db: fixture.pg.db,
      redis: env.redis,
      subjectFactsRedis: fixture.redis.writer,
      subjectAccessRepair: {
        async repairSubject() {
          return { status: "stable" as const };
        },
      },
      logger,
      clock: { nowDate: () => new Date() },
      config: { ...env.userDocument, backfillBatchSize: env.userDocument.repair.limit },
    });
    fixture.stopExecutors.push(consumer.close);
    await consumer.startConsumers();
    let schedule: ReturnType<typeof startDocumentRepairSchedule> | undefined;
    fixture.stopExecutors.push(() => schedule?.close());
    await fixture.pg.sql.begin(async (tx) => {
      await tx`LOCK TABLE user_document_outbox IN ACCESS EXCLUSIVE MODE`;
      const peer = createMaintenancePostgresResources({
        databaseUrl: fixture.pg.databaseUrl,
        deadlineMs: 60_000,
        scope: "organization",
      });
      fixture.stopExecutors.push(() => peer.close("fixture-cleanup"));
      const peerOutcome = (async () => await peer.db.execute("SELECT count(*) FROM user_document_outbox"))().then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      await waitUntil(async () => {
        const rows = await fixture.pg.sql`SELECT pid FROM pg_stat_activity
          WHERE application_name=${peer.applicationName} AND state='active' AND wait_event_type='Lock'`;
        return rows.length === 1;
      });
      schedule = startDocumentRepairSchedule({ document: "user", env, enabledModuleKeys: ["user-document"], logger });
      let commandOwner: string | undefined;
      await waitUntil(async () => {
        const [row] = await fixture.pg.sql<{ application_name: string }[]>`
          SELECT application_name FROM pg_stat_activity WHERE datname=current_database() AND application_name LIKE 'iam-user-%'
            AND wait_event_type='Lock' AND query LIKE '%user_document_outbox%'
        `;
        commandOwner = row?.application_name;
        return commandOwner !== undefined;
      });
      const started = performance.now();
      await schedule.close();
      expect(performance.now() - started).toBeLessThan(6_000);
      const owner = commandOwner;
      if (owner === undefined) throw new Error("The active repair command did not expose its PostgreSQL owner");
      // Both the lock and the independent same-role peer are still live here.
      // SQL timeout is 60s, so it cannot stand in for the <6s shutdown budget.
      const sessions = await fixture.pg.sql`SELECT pid,state,wait_event_type,query_start,application_name
        FROM pg_stat_activity WHERE application_name=${owner} OR application_name=${`${owner}-cancel`}`;
      const peers = await fixture.pg.sql`SELECT pid,state,wait_event_type FROM pg_stat_activity
        WHERE application_name=${peer.applicationName}`;
      expect([...peers]).toMatchObject([{ state: "active", wait_event_type: "Lock" }]);
      expect([...sessions]).toEqual([]);
      await peer.close("deadline");
      const canceledPeer = await peerOutcome;
      expect(canceledPeer).toHaveProperty("error");
    });

    const repaired = await consumer.maintenance.repairFailedOrStale({ staleBefore: new Date(), limit: 10 });
    expect(repaired.failed).toBe(0);
    await waitUntil(async () => (await fixture.published())?.post_publication_status === "processed");
    const document = await fixture.published();
    const ping = await fixture.redis.observer.ping();
    expect(document?.document_name).toBe("Scheduled user");
    expect(ping).toBe("PONG");
  });
}, 25_000);

test("Worker shutdown waits for its blocked repair database owner and preserves a peer", async () => {
  await withFixture(async (fixture) => {
    const peer = createMaintenancePostgresResources({
      databaseUrl: fixture.pg.databaseUrl,
      deadlineMs: 60_000,
      scope: "organization",
    });
    fixture.stopExecutors.push(() => peer.close("fixture-cleanup"));
    await fixture.pg.sql.begin(async (tx) => {
      await tx`LOCK TABLE user_document_outbox IN ACCESS EXCLUSIVE MODE`;
      const peerOutcome = (async () => await peer.db.execute("SELECT count(*) FROM user_document_outbox"))().then(
        () => undefined,
        (error: unknown) => error,
      );
      await waitUntil(async () => {
        const rows = await fixture.pg.sql`SELECT pid FROM pg_stat_activity
          WHERE application_name=${peer.applicationName} AND wait_event_type='Lock'`;
        return rows.length === 1;
      });
      let owner: string | undefined;
      const { output, shutdownMs, failure } = await stopWorkerDuringRepair(
        fixture.startEntry({
          IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS: "60000",
          IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS: "60000",
        }),
        async () => {
          const [row] = await fixture.pg.sql<
            { application_name: string }[]
          >`SELECT application_name FROM pg_stat_activity
            WHERE datname=current_database() AND application_name LIKE 'iam-user-%' AND wait_event_type='Lock'`;
          owner = row?.application_name;
          return owner !== undefined;
        },
      );
      if (!owner) throw new Error("Did not observe the blocked repair PostgreSQL owner");
      const sessions = await fixture.pg.sql`SELECT pid FROM pg_stat_activity
          WHERE application_name=${owner} OR application_name=${`${owner}-cancel`}`;
      const peers = await fixture.pg.sql`SELECT state,wait_event_type FROM pg_stat_activity
          WHERE application_name=${peer.applicationName}`;
      expect(shutdownMs).toBeLessThan(6000);
      expect(failure).toBeUndefined();
      expect(output).toContain('"signal":"SIGTERM"');
      expect(output).toContain("worker shutting down");
      expect(output).toContain('"event":"user_document.repair.stopped"');
      expect([...sessions]).toEqual([]);
      expect([...peers]).toMatchObject([{ state: "active", wait_event_type: "Lock" }]);
      await peer.close("fixture-cleanup");
      const peerFailure = await peerOutcome;
      expect(peerFailure).toHaveProperty("cause");
    });
  });
}, 25000);

test("Worker shutdown reports a failure when it cannot cancel the repair database invocation", async () => {
  await withFixture(async (fixture) => {
    await runWithOwnedTestResources(async ({ registerCleanup }) => {
      const role = `iam_shutdown_${randomUUID().replaceAll("-", "")}`;
      const password = randomUUID();
      const target = new URL(fixture.pg.databaseUrl);
      target.username = role;
      target.password = password;
      let owner: string | undefined;
      await fixture.pg.sql.unsafe(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
      registerCleanup(async () => {
        await fixture.pg.sql.unsafe(`DROP ROLE "${role}"`);
      });
      registerCleanup(async () => {
        await fixture.pg.sql.unsafe(`DROP OWNED BY "${role}"`);
      });
      registerCleanup(async () => {
        await fixture.pg.sql`GRANT EXECUTE ON FUNCTION pg_catalog.pg_cancel_backend(integer) TO PUBLIC`;
        if (owner)
          await closeMaintenancePostgresInvocation({
            databaseUrl: target.toString(),
            scope: "user",
            invocationId: owner.slice("iam-user-".length),
          });
        const remaining = await fixture.pg.sql`SELECT pid FROM pg_stat_activity WHERE usename=${role}`;
        expect([...remaining]).toEqual([]);
      });
      await fixture.pg.sql.unsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
      await fixture.pg.sql.unsafe(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${role}"`);
      await fixture.pg.sql.unsafe(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${role}"`);
      await fixture.pg.sql`REVOKE EXECUTE ON FUNCTION pg_catalog.pg_cancel_backend(integer) FROM PUBLIC`;
      await fixture.pg.sql.begin(async (tx) => {
        await tx`LOCK TABLE user_document_outbox IN ACCESS EXCLUSIVE MODE`;
        const { output, failure } = await stopWorkerDuringRepair(
          fixture.startEntry({
            IAM_WORKER_DATABASE_URL: target.toString(),
            IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS: "60000",
            IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS: "60000",
          }),
          async () => {
            const [row] = await fixture.pg.sql<
              { application_name: string }[]
            >`SELECT application_name FROM pg_stat_activity
              WHERE usename=${role} AND application_name LIKE 'iam-user-%' AND wait_event_type='Lock'`;
            owner = row?.application_name;
            return owner !== undefined;
          },
        );
        expect(failure).toBeInstanceOf(AggregateError);
        expect(String(failure)).toContain("Worker schedules failed to close");
        expect(output).toContain('"signal":"SIGTERM"');
        expect(output).toContain("worker shutting down");
        if (!owner) throw new Error("Did not observe the blocked repair PostgreSQL owner");
        const unconfirmed = await fixture.pg.sql`SELECT state,wait_event_type FROM pg_stat_activity
            WHERE application_name=${owner}`;
        expect([...unconfirmed]).toMatchObject([{ state: "active", wait_event_type: "Lock" }]);
      });
    });
  });
}, 25000);

const getPostgres = useDrizzlePostgresTestHarness({ client: { max: 4 } });

test.each(["deadline", "SIGTERM"] as const)(
  "the User Document repair child closes stalled Redis connections on %s",
  async (reason) => {
    await runWithOwnedTestResources(async ({ registerCleanup }) => {
      const sockets = new Set<Socket>();
      const connected = Promise.withResolvers<void>();
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        socket.resume();
        // The repair child owns both a BullMQ producer and the offline maintenance client.
        if (sockets.size === 2) connected.resolve();
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      registerCleanup(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a loopback TCP address");

      const input: DocumentRepairInvocation = {
        document: "user",
        postgresInvocationId: randomUUID(),
        limit: 10,
        deadlineMs: reason === "deadline" ? 300 : 30_000,
        env: {
          nodeEnv: "test",
          databaseUrl: getPostgres().databaseUrl,
          redis: { host: "127.0.0.1", port: address.port, db: 15, password: "test-password" },
          log: { level: "info", format: "json" },
          userDocument: { rebuildBatchSize: 25, repairStaleSeconds: 300 },
          organizationDocument: { repairStaleSeconds: 300 },
        },
      };
      const command = startProcess(
        spawnOwnedProcessTree({
          executable: process.execPath,
          args: ["--no-env-file", "run", "src/index.ts", "--internal-document-repair"],
          cwd: fileURLToPath(new URL("../../", import.meta.url)),
          env: { ...process.env, IAM_WORKER_DOCUMENT_REPAIR_INPUT: JSON.stringify(input) },
        }),
        { timeoutMs: 7_000 },
      );
      registerCleanup(command.stop);
      await Promise.race([
        connected.promise,
        command.completed.then(() => {
          throw new Error(`Repair child finished before opening its Redis connections\n${command.output()}`);
        }),
      ]);
      const started = performance.now();
      if (reason === "SIGTERM") expect(command.child.kill("SIGTERM")).toBe(true);
      const result = await command.completed;

      expect(performance.now() - started).toBeLessThan(1_500);
      expect(result.outcome).toEqual({ exitCode: reason === "deadline" ? 1 : 143, signal: null });
      expect(result.executionFailure).toBeUndefined();
      expect(result.cleanupFailure).toBeUndefined();
      expect(command.output()).toContain(`"reason":"${reason}"`);
      expect(command.output()).toContain("User Document command shutting down");
      expect(command.output()).toContain('"cleanupFailed":false');
      expect(sockets.size).toBe(0);
    });
  },
  10_000,
);

async function withFixture(
  work: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<void>,
  initialAccessState: "enabled" | "disabled" = "enabled",
) {
  const stopExecutors: Array<() => Promise<void> | void> = [];
  await runWithOwnedTestResources(async ({ registerCleanup }) => {
    registerCleanup(async () => {
      if (stopExecutors.length) await resetRedisTestDatabase(stopExecutors);
    });
    await work(await createFixture(stopExecutors, initialAccessState));
  });
}

async function createFixture(
  stopExecutors: Array<() => Promise<void> | void>,
  initialAccessState: "enabled" | "disabled",
) {
  const pg = getPostgres();
  const redis = await createWorkerRedisTestHarness();
  stopExecutors.push(redis.close);
  const subject = randomUUID();
  const clock = { nowDate: () => new Date() };
  const uow = createUnitOfWork({
    db: pg.db,
    logger,
    createTxPorts: (db, lifecycle) => ({
      db,
      invalidation: createUserDocumentInvalidation({
        db,
        lifecycle,
        clock,
        jobProducer: {
          async enqueueOutboxEntries() {
            throw new Error("lost queue wake");
          },
        },
      }),
    }),
  });
  await uow.transaction(async (tx) => {
    await tx.db.insert(users).values({
      id: 1,
      subjectIdentifier: subject,
      username: "scheduled",
      name: "Scheduled user",
      status: UserStatus.Enable,
    });
    await tx.invalidation.recordChanges([{ kind: "user", userId: 1 }]);
  });
  await createSubjectAccessBootstrap({ redis: redis.writer, random: { uuid: randomUUID } }).seedMany(
    [{ subjectIdentifier: subject, state: initialAccessState }],
    new Date(),
  );
  function environment(overrides: NodeJS.ProcessEnv = {}) {
    return {
      ...redis.commandEnvironment(),
      IAM_WORKER_DATABASE_URL: pg.databaseUrl,
      IAM_WORKER_ENABLED_MODULES: "user-document",
      IAM_WORKER_HTTP_ENABLED: "false",
      IAM_WORKER_BULL_BOARD_ENABLED: "false",
      IAM_WORKER_BULL_BOARD_AUTH_ENABLED: "false",
      IAM_WORKER_LOG_LEVEL: "info",
      IAM_WORKER_USER_DOCUMENT_REPAIR_ENABLED: "true",
      IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS: "5000",
      IAM_WORKER_USER_DOCUMENT_REPAIR_LIMIT: "10",
      IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS: "5000",
      ...overrides,
    };
  }
  return {
    pg,
    redis,
    subject,
    stopExecutors,
    startEntry(overrides: NodeJS.ProcessEnv = {}) {
      return startWorker(environment(overrides));
    },
    parsedEnv(overrides: NodeJS.ProcessEnv = {}) {
      return parseFixtureWorkerEnv(environment(overrides));
    },
    async published() {
      const [row] = await pg.sql<{ document_name: string; source_version: string; post_publication_status: string }[]>`
        SELECT name AS document_name,source_version,post_publication_status
        FROM user_document JOIN user_document_rebuild_state USING (user_id) WHERE user_id=1`;
      return row;
    },
  };
}

async function stopWorkerDuringRepair(
  pending: ReturnType<typeof startWorker>,
  repairIsBlocked: () => Promise<boolean>,
) {
  const worker = await pending;
  let failure: unknown;
  let started = performance.now();
  try {
    await waitUntil(repairIsBlocked);
    started = performance.now();
  } finally {
    try {
      await worker.stop();
    } catch (error) {
      failure = error;
    }
  }
  return { output: worker.output(), shutdownMs: performance.now() - started, failure };
}

async function waitUntil(predicate: () => Promise<boolean>, signal = AbortSignal.timeout(10_000)) {
  while (!signal.aborted) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Scheduled repair integration did not converge");
}
