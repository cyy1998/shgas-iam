import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { createOrganizationDocumentInvalidation } from "@backend/documents/core/organization/producer";
import { createSubjectFactsRedisCache, DocumentFactsCacheRecordSchema } from "@backend/documents/core/user";
import { createUserDocumentInvalidation } from "@backend/documents/core/user/producer";
import { createUserDocumentWorkerModule } from "@backend/documents/jobs/documents/user";
import { createSubjectAccessBarrier } from "@backend/identity/subject-access";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@backend/identity/subject-access/redis";
import {
  closeMaintenancePostgresInvocation,
  createMaintenancePostgresResources,
} from "@backend/platform/db/maintenance";
import { organizationClosures, organizations, users } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import type { DocumentRepairInvocation } from "@backend/surfaces/worker/env";
import { OrganizationLevel, OrganizationType, UserStatus } from "@iam/contracts-core";
import { resetRedisTestDatabase, runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { spawnOwnedProcessTree, startProcess } from "@iam/test-support/process-smoke-harness";
import { createWorkerRedisTestHarness } from "../support/redis-test-harness";
import { observeWorker, parseFixtureWorkerEnv, startWorker } from "../support/worker-composition.fixture";

const organizationRetryMs = 175;
const bothSchedules = {
  IAM_WORKER_ENABLED_MODULES: "user-document,organization-document",
  IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_ENABLED: "true",
  IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_LIMIT: "10",
  IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_INTERVAL_MS: String(organizationRetryMs),
  IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_DEADLINE_MS: String(organizationRetryMs),
};

const logger = createLogger({
  sourceApp: LoggerSourceApp.Worker,
  nodeEnv: "test",
  logLevel: "silent",
  logFormat: "json",
});

test("User repair publishes and restores Subject Access while Organization repair times out and retries", async () => {
  await withFixture(async (fixture) => {
    await fixture.seedOrganization();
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
    const { release, lockOutcome } = await lockOrganizationOutbox(fixture);
    let recoveredUserWhileOrganizationWasBlocked = false;
    let document: Awaited<ReturnType<typeof fixture.published>>;
    try {
      document = await observeWorker({
        label: "independent User and Organization repair schedules",
        start: () => fixture.startEntry(bothSchedules),
        timeoutMs: 5_000,
        probe: async (output) => {
          const user = await fixture.published();
          if (user?.document_name !== "Scheduled user" || user.post_publication_status !== "processed") return;
          const [access] = await bootstrap.inspectMany([fixture.subject]);
          if (
            access?.status !== "valid" ||
            access.record.state !== "enabled" ||
            access.record.transitionId !== transition.transitionId
          )
            return;
          if (!recoveredUserWhileOrganizationWasBlocked) {
            if (!output.includes('"event":"organization_document.repair.failed"')) return;
            expect(await fixture.publishedOrganization()).toBeUndefined();
            recoveredUserWhileOrganizationWasBlocked = true;
            release();
            const failure = await lockOutcome;
            if (failure !== undefined) throw failure;
          }
          const organization = await fixture.publishedOrganization();
          if (organization?.name === "Scheduled organization" && organization.status === "processed") return user;
        },
      });
    } finally {
      release();
    }
    const storedFacts = await createSubjectFactsRedisCache(fixture.redis.observer).read(fixture.subject);
    const facts = storedFacts === null ? null : DocumentFactsCacheRecordSchema.parse(JSON.parse(storedFacts));
    const [access] = await bootstrap.inspectMany([fixture.subject]);
    const [outbox] = await fixture.pg.sql`SELECT status FROM user_document_outbox`;
    expect(document?.document_name).toBe("Scheduled user");
    expect(outbox?.status).toBe("processed");
    const [organizationOutbox] = await fixture.pg.sql`SELECT status FROM organization_document_outbox`;
    expect(organizationOutbox?.status).toBe("processed");
    expect(facts).toMatchObject({
      kind: "document",
      subjectIdentifier: fixture.subject,
      sourceVersion: document?.source_version,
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

test("a real repair cleanup failure stops only that schedule and leaves the other Document recovery running", async () => {
  await withFixture(async (fixture) => {
    await fixture.seedOrganization();
    await runWithOwnedTestResources(async ({ registerCleanup }) => {
      const role = `iam_cleanup_${randomUUID().replaceAll("-", "")}`;
      const password = randomUUID();
      const databaseUrl = new URL(fixture.pg.databaseUrl);
      databaseUrl.username = role;
      databaseUrl.password = password;
      await fixture.pg.sql.unsafe(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
      let lock: Promise<unknown> | undefined;
      let release = () => {};

      registerCleanup(async () => {
        await fixture.pg.sql.unsafe(`DROP ROLE "${role}"`);
      });
      registerCleanup(async () => {
        await fixture.pg.sql.unsafe(`DROP OWNED BY "${role}"`);
      });
      registerCleanup(async () => {
        await fixture.pg.sql`GRANT EXECUTE ON FUNCTION pg_catalog.pg_cancel_backend(integer) TO PUBLIC`;
      });
      registerCleanup(async () => {
        release();
        if (lock) {
          const failure = await lock;
          if (failure) throw failure;
        }
      });
      await fixture.pg.sql.unsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
      await fixture.pg.sql.unsafe(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${role}"`);
      await fixture.pg.sql.unsafe(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${role}"`);
      // A real control-connection permission failure, isolated to this disposable database.
      await fixture.pg.sql`REVOKE EXECUTE ON FUNCTION pg_catalog.pg_cancel_backend(integer) FROM PUBLIC`;
      const acquired = Promise.withResolvers<void>();
      const releaseGate = Promise.withResolvers<void>();
      release = () => releaseGate.resolve();
      lock = fixture.pg.sql
        .begin(async (tx) => {
          await tx`LOCK TABLE organization_document_outbox IN ACCESS EXCLUSIVE MODE`;
          acquired.resolve();
          await releaseGate.promise;
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      await acquired.promise;
      let cleanupObservedAt: number | undefined;
      const result = await observeWorker({
        label: "required cleanup failure stops one production schedule",
        allowShutdownFailure: true,
        start() {
          return fixture.startEntry({
            IAM_WORKER_DATABASE_URL: databaseUrl.toString(),
            ...bothSchedules,
          });
        },

        timeoutMs: 5_000,

        probe: async (output) => {
          if (!output.includes('"event":"organization_document.repair.cleanup-failed"')) return;
          cleanupObservedAt ??= performance.now();
          release();
          const lockFailure = await lock;
          if (lockFailure) throw lockFailure;
          const [user] = await fixture.pg.sql`SELECT user_document.name,post_publication_status
            FROM user_document JOIN user_document_rebuild_state USING (user_id) WHERE user_id=1`;
          if (user?.name !== "Scheduled user" || user.post_publication_status !== "processed") return;
          if (performance.now() - cleanupObservedAt < organizationRetryMs + 50) return;
          const [outbox] = await fixture.pg.sql`SELECT status FROM organization_document_outbox`;
          const organization = await fixture.publishedOrganization();
          return { outbox: outbox?.status, organization, output };
        },
      });
      expect(result.outbox).toBe("pending");
      expect(result.organization).toBeUndefined();
      expect(result.output.match(/"event":"organization_document.repair.started"/gu)).toHaveLength(1);
      expect(result.output).toContain('"exitCode":70');
      const sessions = await fixture.pg.sql`SELECT pid FROM pg_stat_activity WHERE usename=${role}`;
      expect([...sessions]).toEqual([]);
    });
  });
}, 30000);

test("Worker shutdown reclaims its blocked repair owner and preserves a peer and active consumer", async () => {
  await withFixture(async (fixture) => {
    const env = fixture.parsedEnv();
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
    const repaired = await consumer.maintenance.repairFailedOrStale({ staleBefore: new Date(), limit: 10 });
    expect(repaired.failed).toBe(0);
    await waitUntil(async () => (await fixture.published())?.post_publication_status === "processed");
    expect(await fixture.redis.observer.ping()).toBe("PONG");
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

async function lockOrganizationOutbox(fixture: Awaited<ReturnType<typeof createFixture>>) {
  const acquired = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const lockOutcome = fixture.pg.sql
    .begin(async (tx) => {
      await tx`LOCK TABLE organization_document_outbox IN ACCESS EXCLUSIVE MODE`;
      acquired.resolve();
      await released.promise;
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  fixture.stopExecutors.push(async () => {
    released.resolve();
    const failure = await lockOutcome;
    if (failure !== undefined) throw failure;
  });
  await Promise.race([
    acquired.promise,
    lockOutcome.then((failure) => {
      throw failure;
    }),
  ]);
  return { release: () => released.resolve(), lockOutcome };
}

const getPostgres = useDrizzlePostgresTestHarness({ client: { max: 4 } });

test.each(["deadline", "SIGTERM"] as const)(
  "the User Document repair child closes stalled Redis connections on %s",
  async (reason) => {
    await runWithOwnedTestResources(async ({ registerCleanup }) => {
      const expectedRedisConnectionCount = 2;
      const sockets = new Set<Socket>();
      const connected = Promise.withResolvers<void>();
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        socket.resume();
        if (sockets.size === expectedRedisConnectionCount) connected.resolve();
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
        deadlineMs: reason === "deadline" ? 125 : 30_000,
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
          args: ["--no-env-file", "run", "src/entry/worker.ts", "--internal-document-repair"],
          cwd: fileURLToPath(new URL("../../../", import.meta.url)),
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
  const lostWake = {
    async enqueueOutboxEntries() {
      throw new Error("lost queue wake");
    },
  };
  const uow = createUnitOfWork({
    db: pg.db,
    logger,
    createTxPorts: (db, lifecycle) => ({
      db,
      organization: createOrganizationDocumentInvalidation({
        db,
        lifecycle,
        clock,
        jobProducer: lostWake,
      }),
      invalidation: createUserDocumentInvalidation({
        db,
        lifecycle,
        clock,
        jobProducer: lostWake,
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
      IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS: "2000",
      IAM_WORKER_USER_DOCUMENT_REPAIR_LIMIT: "10",
      IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS: "1500",
      ...overrides,
    };
  }
  return {
    pg,
    redis,
    subject,
    stopExecutors,
    async seedOrganization() {
      await uow.transaction(async (tx) => {
        await tx.db.insert(organizations).values({
          id: 1,
          orgCode: "SCHEDULED",
          orgName: "Scheduled organization",
          parentId: -1,
          path: "/1",
          level: OrganizationLevel.One,
          orgType: OrganizationType.Department,
        });
        await tx.db.insert(organizationClosures).values({ ancestorId: 1, descendantId: 1, depth: 0 });
        await tx.organization.recordChanges([{ kind: "created", organizationId: 1 }]);
      });
    },
    async publishedOrganization() {
      const [row] = await pg.sql<{ name: string; status: string }[]>`
        SELECT name, organization_document_rebuild_state.status
        FROM organization_document JOIN organization_document_rebuild_state USING (organization_id) WHERE organization_id=1`;
      return row;
    },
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
