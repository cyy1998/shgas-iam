import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { createSessionKernel } from "@backend/identity/session-kernel";
import { encodeSubjectAccessContext } from "@backend/identity/subject-access";
import { createSubjectAccessBootstrap } from "@backend/identity/subject-access/redis";
import {
  auditLogs,
  clients,
  employments,
  organizationClosures,
  organizations,
  positions,
  roles,
  users,
} from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import { createDrizzlePostgresTestHarness, type DrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { EmploymentStatus, OrganizationLevel, OrganizationType, RoleAssignmentTargetType } from "@iam/contracts-core";
import { requireDedicatedRedisTestUrl, resetRedisTestDatabase } from "@iam/test-support/external-test-resources";
import {
  allocateLoopbackPort,
  createProcessSmokeEnvironment,
  spawnOwnedProcessTree,
  startProcess,
  waitForReadiness,
} from "@iam/test-support/process-smoke-harness";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { startEmploymentWorker, waitFor, waitForEmploymentWorkerLock } from "../support/employment-worker";
import { createWorkerRedisTestHarness, type WorkerRedisTestHarness } from "../support/redis-test-harness";

const adminApiRoot = fileURLToPath(new URL("../../../", import.meta.url));
const clientCode = "iam-admin";
const namespace = "employment-admin-race";
const date = Temporal.Now.plainDateISO("Asia/Shanghai");
const dueDate = date.add({ days: 2 }).toString();
const extendedEnd = date.add({ days: 4 }).toString();
const workerTime = `${dueDate}T08:00:00+08:00`;

const cases = [
  {
    name: "a date extension wins over a Worker expiry candidate",
    startTime: null,
    endTime: dueDate,
    command: "update",
    expected: { status: EmploymentStatus.Enable, startTime: null, endTime: extendedEnd, isPrimary: true },
  },
  {
    name: "an Admin pause wins over a Worker activation candidate",
    startTime: dueDate,
    endTime: null,
    command: "pause",
    expected: { status: EmploymentStatus.Pause, startTime: dueDate, endTime: null, isPrimary: true },
  },
  {
    name: "an Admin end wins over a Worker activation candidate",
    startTime: dueDate,
    endTime: null,
    command: "end",
    expected: { status: EmploymentStatus.Disable, startTime: null, endTime: date.toString(), isPrimary: false },
  },
] as const;

let pg: DrizzlePostgresTestHarness;
let redis: WorkerRedisTestHarness;
let admin: Awaited<ReturnType<typeof startAdmin>>;
const stopExecutors: Array<() => Promise<void> | void> = [];

beforeAll(async () => {
  pg = await createDrizzlePostgresTestHarness({ client: { max: 4 } });
  redis = await createWorkerRedisTestHarness();
  stopExecutors.push(redis.close);
  const auth = await seedAdmin(pg, redis);
  admin = await startAdmin(pg, stopExecutors, auth);
});

afterAll(async () => {
  try {
    if (stopExecutors.length > 0) await resetRedisTestDatabase(stopExecutors);
  } finally {
    await pg?.close();
  }
});

for (const scenario of cases) {
  test(scenario.name, async () => {
    const creation = await admin.mutate("create", {
      username: `employee-${scenario.command}`,
      orgCode: "RACE",
      posCode: "RACE",
      startTime: scenario.startTime,
      endTime: scenario.endTime,
      isPrimary: true,
    });
    const {
      changed,
      result: { id },
    } = z.object({ changed: z.boolean(), result: z.object({ id: z.number() }) }).parse(creation);
    expect(changed).toBe(true);
    const initial = await admin.detail(id);
    expect(initial).toMatchObject({
      status: scenario.startTime === null ? EmploymentStatus.Enable : EmploymentStatus.Pending,
      startTime: scenario.startTime,
      endTime: scenario.endTime,
    });

    let mutation: ReturnType<typeof admin.mutate> | undefined;
    let worker: Awaited<ReturnType<typeof startEmploymentWorker>> | undefined;
    try {
      await pg.sql.begin(async (held) => {
        const [blocker] = await held<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        if (!blocker) throw new Error("Expected a PostgreSQL connection holding the fixture lock");
        await held`SELECT id FROM employment WHERE id = ${id} FOR UPDATE`;
        mutation =
          scenario.command === "update"
            ? admin.mutate("update", { id, data: { startTime: null, endTime: extendedEnd } })
            : admin.mutate(scenario.command, { id });
        void mutation.catch(() => {});

        const adminPid = await Promise.race([
          mutation.then(() => {
            throw new Error("Admin mutation finished before acquiring the locked Employment");
          }),
          waitFor("Admin waiting on the fixture Employment lock", async () => {
            const [waiting] = await pg.sql<{ pid: number }[]>`
              SELECT pid FROM pg_stat_activity
              WHERE ${blocker.pid} = ANY(pg_blocking_pids(pid))`;
            return waiting?.pid;
          }),
        ]);
        worker = await startEmploymentWorker({ pg, redis, stopExecutors, initialTime: workerTime });
        // The Worker selected the old state and queued behind the already waiting Admin write.
        await waitForEmploymentWorkerLock(pg, adminPid);
      });
      if (!mutation) throw new Error("Expected an in-flight Admin mutation");
      const outcome = await mutation;
      expect(outcome).toMatchObject({ changed: true, result: null });
      if (!worker) throw new Error("Expected Worker to observe the locked Employment");
      await worker.waitForEvent("employment.lifecycle.completed");

      const current = await admin.detail(id);
      expect(current).toMatchObject(scenario.expected);
      const events = await pg.db
        .select({ action: auditLogs.action, actorType: auditLogs.actorType })
        .from(auditLogs)
        .where(and(eq(auditLogs.targetType, "employment"), eq(auditLogs.targetId, id)))
        .orderBy(auditLogs.id);
      expect(events).toEqual([
        { action: "admin.employment.create", actorType: "admin" },
        { action: `admin.employment.${scenario.command}`, actorType: "admin" },
      ]);
    } finally {
      // The locking transaction has exited before the pending HTTP operation is drained.
      await mutation?.catch(() => {});
      await worker?.stop();
    }
  }, 45_000);
}

async function seedAdmin(pg: DrizzlePostgresTestHarness, redis: WorkerRedisTestHarness) {
  const subjectIdentifier = randomUUID();
  const [actor] = await pg.db
    .insert(users)
    .values({
      username: "race-admin",
      name: "Race Admin",
      subjectIdentifier,
    })
    .returning({ id: users.id });
  await pg.db
    .insert(users)
    .values(cases.map(({ command }) => ({ username: `employee-${command}`, name: "Race Employee" })));
  const [organization] = await pg.db
    .insert(organizations)
    .values({
      orgCode: "RACE",
      orgName: "Race organization",
      path: "/1",
      id: 1,
      level: OrganizationLevel.One,
      orgType: OrganizationType.Company,
    })
    .returning({ id: organizations.id });
  const [position] = await pg.db
    .insert(positions)
    .values({
      posCode: "RACE",
      posName: "Race position",
    })
    .returning({ id: positions.id });
  const [client] = await pg.db
    .insert(clients)
    .values({
      clientCode,
      clientName: "Race Admin",
      clientSecret: "test-only",
      extAttributes: {},
    })
    .returning({ id: clients.id });
  if (!actor || !organization || !position || !client) throw new Error("Failed to seed Admin fixture");
  await pg.db.insert(organizationClosures).values({
    ancestorId: organization.id,
    descendantId: organization.id,
    depth: 0,
  });
  const [adminEmployment] = await pg.db
    .insert(employments)
    .values({
      userId: actor.id,
      orgId: organization.id,
      posId: position.id,
      status: EmploymentStatus.Enable,
    })
    .returning({ id: employments.id });
  const [role] = await pg.db
    .insert(roles)
    .values({
      clientId: client.id,
      roleCode: "iam:admin",
      roleName: "Administrator",
    })
    .returning({ id: roles.id });
  if (!adminEmployment || !role) throw new Error("Failed to seed Admin authorization");
  await pg.db.insert(roleAssignments).values({
    roleId: role.id,
    targetType: RoleAssignmentTargetType.Employment,
    targetId: adminEmployment.id,
    includeDescendants: false,
  });

  const bootstrap = createSubjectAccessBootstrap({ redis: redis.writer, random: { uuid: randomUUID } });
  await bootstrap.seedMany([{ subjectIdentifier, state: "enabled" }], new Date());
  const [barrier] = await bootstrap.inspectMany([subjectIdentifier]);
  if (barrier?.status !== "valid" || barrier.record.state !== "enabled" || !barrier.record.transitionId)
    throw new Error("Missing enabled Admin Subject Access record");
  const kernel = createSessionKernel({
    redis: redis.writer,
    namespace,
    userSessionTtlSeconds: 3600,
    clientSessionTtlSeconds: 1800,
    assertOperationActive() {},
  });
  const root = await kernel.forOperation({}).createUserSession({
    subjectIdentifier,
    subjectContext: encodeSubjectAccessContext({
      version: 1,
      subjectIdentifier,
      transitionId: barrier.record.transitionId,
    }),
    amr: ["pwd"],
  });
  return root.bearer;
}

async function startAdmin(
  pg: DrizzlePostgresTestHarness,
  stopExecutors: Array<() => Promise<void> | void>,
  authorization: string,
) {
  // Exercise the Admin HTTP boundary while Worker composition runs in this test process.
  const port = await allocateLoopbackPort("localhost");
  const origin = `http://localhost:${port}`;
  const running = startProcess(
    spawnOwnedProcessTree({
      executable: process.execPath,
      args: ["--no-env-file", "run", "src/entry/admin.ts"],
      cwd: adminApiRoot,
      env: createProcessSmokeEnvironment({
        source: process.env,
        temporaryDirectory: "/tmp",
        overrides: {
          NODE_ENV: "test",
          IAM_ADMIN_API_DATABASE_URL: pg.databaseUrl,
          IAM_ADMIN_API_REDIS_URL: requireDedicatedRedisTestUrl(),
          IAM_ADMIN_API_PORT: String(port),
          IAM_ADMIN_API_ADMIN_CLIENT_CODES: clientCode,
          IAM_ADMIN_API_SESSION_KERNEL_NAMESPACE: namespace,
          IAM_ADMIN_API_LOG_FORMAT: "json",
          IAM_ADMIN_API_LOG_LEVEL: "info",
        },
      }),
    }),
  );
  stopExecutors.push(running.stop);
  await waitForReadiness(
    running,
    async (signal) => {
      const response = await fetch(`${origin}/ready`, { signal });
      const body = await response.json();
      return response.ok && z.object({ status: z.literal("ok") }).safeParse(body).success ? true : undefined;
    },
    `server: ${origin}`,
  );
  async function request(procedure: string, init?: RequestInit) {
    const response = await fetch(`${origin}/rpc/admin.employment.${procedure}`, {
      ...init,
      headers: { Authorization: authorization, Client: clientCode, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(
        `Admin request ${init?.method ?? "GET"} ${procedure} returned ${response.status}: ${JSON.stringify(body)}`,
      );
    }
    return z.object({ result: z.object({ data: z.unknown() }) }).parse(body).result.data;
  }
  return {
    detail: (id: number) => request(`detail?${new URLSearchParams({ input: JSON.stringify({ id }) })}`),
    mutate: (procedure: "create" | "update" | "pause" | "end", input: object) =>
      request(procedure, { method: "POST", body: JSON.stringify(input) }),
  };
}
