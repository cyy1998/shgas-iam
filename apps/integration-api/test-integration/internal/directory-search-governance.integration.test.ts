import { afterEach, expect, test } from "bun:test";
import { randomInt } from "node:crypto";
import createApp from "@iam/api-core/core/create-app";
import { OrganizationStatus, OrganizationType, UserStatus, UserType } from "@iam/contracts";
import { clients, organizationDocuments, userDocuments } from "@iam/db/schema";
import { createDrizzlePostgresTestHarness } from "@iam/db/testing";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "@iam/documents/organization";
import { createIntegrationApiApp } from "@integration-api/app";
import { createDatabaseResource } from "@integration-api/composition/resources";
import { INTERNAL_QUERY_POOL_MAX } from "@integration-api/database-pool-limits";
import { describeDirectoryReadError } from "@integration-api/routes/internal/_directory-read-diagnostic";
import { createInternalHandlerBudget } from "@integration-api/routes/internal/_handler-budget";
import { createOrganizationHandlers } from "@integration-api/routes/internal/organization/organization.handlers";
import { createOrganizationRoute } from "@integration-api/routes/internal/organization/organization.index";
import appConfig from "@integration-api/testing/internal-http.config";
import pino from "pino";
import { integrationRedis, resetIntegrationRedisTestDatabase } from "../support/fixture-lifecycle";
import { testEnvironment } from "../support/resources.fixture";

afterEach(resetIntegrationRedisTestDatabase);

test("organization search authenticates first and distinguishes missing, malformed and empty JSON objects", async () => {
  const pg = await createDrizzlePostgresTestHarness();
  try {
    const api = await createIntegrationApiApp({
      env: testEnvironment(pg.databaseUrl),
      logger: pino({ enabled: false }),
    });
    const close = integrationRedis.registerStopExecutor(api.close);
    try {
      await pg.db.insert(clients).values({
        clientCode: "directory-governance",
        clientName: "Directory governance",
        clientSecret: "governance-key",
        extAttributes: {},
      });
      const request = (body: string | undefined, authenticated = true) =>
        api.app.request("/internal/organizations/search-dsl", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(authenticated && { apikey: "governance-key" }) },
          body,
        });

      for (const body of [undefined, "", "{"]) {
        const denied = await request(body, false);
        const deniedBody = await denied.json();
        expect(denied.status).toBe(401);
        expect(deniedBody).toMatchObject({ code: "AUTH.UNAUTHORIZED", data: null });

        const invalid = await request(body);
        const invalidBody = await invalid.json();
        expect(invalid.status).toBe(422);
        expect(invalidBody).toMatchObject({ code: "COMMON.VALIDATION_FAILED", data: null });
      }
      const valid = await request("{}");
      const validBody = await valid.json();
      expect(valid.status).toBe(200);
      expect(validBody.data).toEqual({ items: [], total: 0, page: null, pageSize: null });
    } finally {
      await close();
    }
  } finally {
    await pg.close();
  }
});

test("expired searches and details leave the shared organization query queue and let a fresh search through", async () => {
  const pg = await createDrizzlePostgresTestHarness();
  const locked = Promise.withResolvers<void>();
  const releaseQueries = Promise.withResolvers<void>();
  const slotsFilled = Promise.withResolvers<void>();
  const started: string[] = [];
  const requestLog: string[] = [];
  const queries: Promise<unknown>[] = [];
  const requests: Promise<Response>[] = [];
  const repository = createOrganizationDocumentQueryRepository(pg.db);
  // Hold real SQL beyond the HTTP deadline using the test harness pool.
  const lock = pg.sql.begin(async (tx) => {
    await tx`LOCK TABLE organization_document IN ACCESS EXCLUSIVE MODE`;
    locked.resolve();
    await releaseQueries.promise;
  });

  function atQueryBoundary<T>(kind: string, execute: () => Promise<T>) {
    started.push(kind);
    if (started.length === 5) slotsFilled.resolve();
    const query = execute();
    queries.push(query);
    return query;
  }

  try {
    await Promise.race([locked.promise, lock]);
    const handlers = createOrganizationHandlers({
      organizationDocument: createOrganizationDocumentQueryService({
        repository: {
          searchCurrentDocuments: (filter, sort, pagination, plan, startQuery) => {
            startQuery?.();
            return atQueryBoundary("search", () => repository.searchCurrentDocuments(filter, sort, pagination, plan));
          },
          getCurrentDocumentByCode: (code, startQuery) => {
            startQuery?.();
            return atQueryBoundary("detail", () => repository.getCurrentDocumentByCode(code));
          },
        },
      }),
      auditLogWriter: { recordAuditLog: async () => {} },
      organizationService: {
        findOrganizationByCode: async () => null,
        getOrganizationByCode: async () => {
          throw new Error("unexpected source lookup");
        },
        setOrganization: async () => true,
        updateOrganization: async () => true,
      },
    });
    const app = createApp(appConfig, {
      env: { NODE_ENV: "test" },
      logger: pino({}, { write: (line) => requestLog.push(line) }),
      describeHandledError: describeDirectoryReadError,
      routes: {
        "./src/routes/internal/organization/organization.index.ts": { default: createOrganizationRoute(handlers) },
      },
      middlewares: {},
    });
    function search(requestId: string) {
      const response = Promise.resolve(
        app.request("/internal/organizations/search-dsl", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-request-id": requestId },
          body: JSON.stringify({ filter: { field: "code", op: "eq", value: "queue-filter-private" } }),
        }),
      );
      requests.push(response);
      return response;
    }

    const active = Promise.all(Array.from({ length: 5 }, (_, index) => search(`active-${index}`)));
    await Promise.race([slotsFilled.promise, active]);
    const detail = Promise.resolve(
      app.request("/internal/organizations/EXPIRED", { headers: { "x-request-id": "queued-detail" } }),
    );
    requests.push(detail);
    const queued = await Promise.all([detail, search("queued-search-1"), search("queued-search-2")]);
    const expired = [...(await active), ...queued];
    for (const response of expired) {
      const body = await response.json();
      expect(response.status).toBe(503);
      expect(body).toMatchObject({ code: "ORGANIZATION_DOCUMENT_UNAVAILABLE", data: null });
    }

    for (let index = 0; index < 5; index++) {
      expectDiagnostic(requestLog, `active-${index}`, { failureStage: "query", errorClass: "TimeoutError" });
    }
    for (const requestId of ["queued-detail", "queued-search-1", "queued-search-2"]) {
      expectDiagnostic(requestLog, requestId, { failureStage: "queue", errorClass: "TimeoutError" });
    }
    expect(requestLog.join("")).not.toContain("queue-filter-private");

    const fresh = search("fresh-search");
    releaseQueries.resolve();
    await lock;
    const recovered = await fresh;
    const recoveredBody = await recovered.json();
    expect(recovered.status).toBe(200);
    expect(recoveredBody.data).toEqual({ items: [], total: 0, page: null, pageSize: null });
    expect(started).toEqual(Array.from({ length: 6 }, () => "search"));
  } finally {
    releaseQueries.resolve();
    await Promise.allSettled([lock]);
    await Promise.allSettled(requests);
    await Promise.allSettled(queries);
    await pg.close();
  }
});

test("an admitted directory read waiting for a connection sends no SQL after the HTTP deadline", async () => {
  const pg = await createDrizzlePostgresTestHarness();
  const pool = createDatabaseResource(pg.databaseUrl, "directory-delayed-checkout", true);
  const release = Promise.withResolvers<void>();
  const held: Promise<void>[] = [];
  let pending: Promise<unknown> | undefined;
  try {
    const probe = randomInt(1, 2 ** 31);
    await pg.sql`ALTER TABLE organization_document RENAME TO organization_document_fixture`;
    await pg.sql.unsafe(`CREATE VIEW organization_document AS
      SELECT 1 AS organization_id, 2 AS schema_version, 'PROBE'::text AS code, 'Probe'::text AS name,
        pg_try_advisory_lock(${probe}::bigint) AS search_visible`);
    const countExecutions = async () => {
      const [row] = await pg.sql<{ count: number }[]>`SELECT count(*)::int AS count FROM pg_locks
        WHERE locktype = 'advisory' AND classid = 0 AND objid = ${probe}::oid AND objsubid = 1`;
      return row?.count;
    };

    await Promise.all(
      Array.from({ length: INTERNAL_QUERY_POOL_MAX }, () => {
        const reserved = Promise.withResolvers<void>();
        const holding = pool.withConnection(undefined, async () => {
          reserved.resolve();
          await release.promise;
        });
        held.push(holding);
        return Promise.race([reserved.promise, holding]);
      }),
    );
    const run = createInternalHandlerBudget();
    const read = (startQuery: () => void) =>
      pool.withConnection(startQuery, (db) =>
        createOrganizationDocumentQueryService({ repository: createOrganizationDocumentQueryRepository(db) }).search(
          {},
        ),
      );
    const response = await run(
      (startQuery) => {
        pending = read(startQuery);
        return pending;
      },
      (stage) => new Error(stage),
    ).catch((error: unknown) => error);
    expect(response).toMatchObject({ message: "queue" });
    release.resolve();
    await Promise.all(held);
    const skipped = await pending?.catch((error: unknown) => error);
    expect(skipped).toMatchObject({ message: "queue" });
    expect(await countExecutions()).toBe(0);

    const recovered = await run(read, (stage) => new Error(stage));
    expect(recovered.items).toEqual([{ code: "PROBE", name: "Probe" }]);
    expect(await countExecutions()).toBe(1);
  } finally {
    release.resolve();
    await Promise.allSettled(held);
    await pending?.catch(() => undefined);
    await pool.close();
    await pg.close();
  }
}, 10_000);

const privateFilter = "governance-private-filter";
const privateDocument = "governance-private-document";
const detailKey = "governance-damaged-row";

const directoryRequests = [
  {
    endpoint: "/internal/users/search-dsl",
    payload: {
      filter: { field: "username", op: "in", value: [privateFilter, detailKey] },
      select: ["employments.roles"],
    },
    code: "USER_SEARCH_UNAVAILABLE",
    documentId: 41,
    failurePath: "employments.roles",
  },
  {
    endpoint: `/internal/users/${detailKey}`,
    code: "USER_SEARCH_UNAVAILABLE",
    documentId: 41,
    failurePath: "document",
  },
  {
    endpoint: "/internal/organizations/search-dsl",
    payload: { filter: { field: "code", op: "in", value: [privateFilter, detailKey] }, select: ["path.code"] },
    code: "ORGANIZATION_DOCUMENT_UNAVAILABLE",
    documentId: 42,
    failurePath: "path",
  },
  {
    endpoint: `/internal/organizations/${detailKey}`,
    code: "ORGANIZATION_DOCUMENT_UNAVAILABLE",
    documentId: 42,
    failurePath: "document",
  },
] as const;

test("production directory searches and details log PostgreSQL SQLSTATE and v2 integrity diagnostics", async () => {
  const pg = await createDrizzlePostgresTestHarness();
  const logs: string[] = [];
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holder: Promise<unknown> | undefined;
  try {
    const api = await createIntegrationApiApp({
      env: testEnvironment(pg.databaseUrl),
      logger: pino({}, { write: (line) => logs.push(line) }),
    });
    const close = integrationRedis.registerStopExecutor(api.close);
    try {
      await pg.db.insert(clients).values({
        clientCode: "directory-governance",
        clientName: "Directory governance",
        clientSecret: "governance-key",
        extAttributes: {},
      });
      await pg.db.insert(userDocuments).values({
        userId: 41,
        subjectIdentifier: "00000000-0000-4000-8000-000000000041",
        schemaVersion: 2,
        sourceVersion: "1",
        publishedAt: new Date(),
        searchVisible: true,
        username: detailKey,
        name: privateDocument,
        status: UserStatus.Enable,
        userType: UserType.Formal,
        publicEmployments: [],
        employmentRoles: { global: [], clients: { "c:directory-governance": null } },
        orgPathCodes: [],
        roleKeys: [],
      });
      await pg.db.insert(organizationDocuments).values({
        organizationId: 42,
        schemaVersion: 2,
        sourceVersion: "1",
        searchVisible: true,
        code: detailKey,
        name: privateDocument,
        type: OrganizationType.Company,
        level: 1,
        status: OrganizationStatus.Enable,
        isVirtual: false,
        isEntity: true,
        path: [null],
        pathCodes: [detailKey],
      });

      async function requestFailure(
        { endpoint, payload, code }: { endpoint: string; payload?: unknown; code: string },
        requestId: string,
      ) {
        const response = await api.app.request(endpoint, {
          method: payload === undefined ? "GET" : "POST",
          headers: {
            apikey: "governance-key",
            "content-type": "application/json",
            "x-request-id": requestId,
          },
          body: payload === undefined ? undefined : JSON.stringify(payload),
        });
        const body = await response.json();
        expect(response.status).toBe(503);
        expect(body).toMatchObject({ code, data: null });
      }

      async function requestAll(stage: string) {
        await Promise.all(directoryRequests.map((request, index) => requestFailure(request, `${stage}-${index}`)));
      }

      await requestAll("integrity");
      for (const [index, { documentId, failurePath }] of directoryRequests.entries()) {
        expectDiagnostic(logs, `integrity-${index}`, {
          failureStage: "integrity",
          documentId,
          failurePath,
          errorClass: expect.any(String),
        });
      }

      holder = pg.sql.begin(async (tx) => {
        await tx`LOCK TABLE user_document, organization_document IN ACCESS EXCLUSIVE MODE`;
        locked.resolve();
        await release.promise;
      });
      await Promise.race([locked.promise, holder]);
      await requestAll("query");
      for (const index of directoryRequests.keys()) {
        expectDiagnostic(logs, `query-${index}`, {
          failureStage: "query",
          sqlState: "57014",
          errorClass: expect.any(String),
        });
      }
      // Both five-slot pools need three waves of two-second SQL timeouts to clear this burst.
      // The last wave stays queued at the five-second HTTP deadline.
      const pools = [
        { kind: "user", search: directoryRequests[0], detail: directoryRequests[1] },
        { kind: "organization", search: directoryRequests[2], detail: directoryRequests[3] },
      ];
      const burst = pools.flatMap(({ kind, search, detail }) =>
        Array.from({ length: 18 }, (_, index) =>
          requestFailure(index % 2 === 0 ? search : detail, `burst-${kind}-${index}`),
        ),
      );
      for (const result of await Promise.allSettled(burst)) {
        if (result.status === "rejected") throw result.reason;
      }
      const entries = logs.map((line) => JSON.parse(line));
      for (const { kind } of pools) {
        const queueTimeouts = entries.filter(
          (entry) => entry.requestId?.startsWith(`burst-${kind}-`) && entry.diagnostic?.failureStage === "queue",
        );
        expect(queueTimeouts.length).toBeGreaterThanOrEqual(3);
        for (const { requestId } of queueTimeouts) {
          expectDiagnostic(logs, requestId, { failureStage: "queue", errorClass: "TimeoutError" });
        }
      }

      release.resolve();
      await holder;
      for (const endpoint of ["/internal/users/search-dsl", "/internal/organizations/search-dsl"]) {
        const response = await api.app.request(endpoint, {
          method: "POST",
          headers: { apikey: "governance-key", "content-type": "application/json" },
          body: "{}",
        });
        expect(response.status).toBe(200);
      }

      for (const [index, template] of [
        [1, "/internal/users/:username"],
        [3, "/internal/organizations/:orgCode"],
      ] as const) {
        const detailLogs = logs
          .map((line) => JSON.parse(line))
          .filter((entry) => entry.requestId === `integrity-${index}` && entry.statusCode === 503);
        expect(detailLogs).toHaveLength(2);
        for (const entry of detailLogs) expect(entry).toMatchObject({ path: template, route: template });
      }
      const output = logs.join("");
      for (const value of [
        privateFilter,
        privateDocument,
        detailKey,
        "Failed query",
        "statement timeout",
        String.raw`from \"user_document\"`,
        String.raw`from \"organization_document\"`,
      ]) {
        expect(output).not.toContain(value);
      }
    } finally {
      release.resolve();
      await Promise.allSettled(holder === undefined ? [] : [holder]);
      await close();
    }
  } finally {
    await pg.close();
  }
});

function expectDiagnostic(logs: string[], requestId: string, diagnostic: Record<string, unknown>) {
  const entries = logs
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.event === "api.error.handled" && entry.requestId === requestId);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ statusCode: 503 });
  expect(entries[0]).not.toHaveProperty("err");
  expect(entries[0].diagnostic).toEqual(diagnostic);
}
