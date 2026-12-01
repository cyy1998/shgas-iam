import { afterEach, expect, test } from "bun:test";
import createApp from "@iam/api-core/core/create-app";
import { clients } from "@iam/db/schema";
import { createDrizzlePostgresTestHarness } from "@iam/db/testing";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "@iam/documents/organization";
import { createIntegrationApiApp } from "@integration-api/app";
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
          searchCurrentDocuments: (...args) =>
            atQueryBoundary("search", () => repository.searchCurrentDocuments(...args)),
          getCurrentDocumentByCode: (code) =>
            atQueryBoundary("detail", () => repository.getCurrentDocumentByCode(code)),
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
      routes: {
        "./src/routes/internal/organization/organization.index.ts": { default: createOrganizationRoute(handlers) },
      },
      middlewares: {},
    });
    function search() {
      const response = Promise.resolve(
        app.request("/internal/organizations/search-dsl", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
      );
      requests.push(response);
      return response;
    }

    const active = Promise.all(Array.from({ length: 5 }, search));
    await Promise.race([slotsFilled.promise, active]);
    const detail = Promise.resolve(app.request("/internal/organizations/EXPIRED"));
    requests.push(detail);
    const queued = await Promise.all([detail, search(), search()]);
    const expired = [...(await active), ...queued];
    for (const response of expired) {
      const body = await response.json();
      expect(response.status).toBe(503);
      expect(body).toMatchObject({ code: "ORGANIZATION_DOCUMENT_UNAVAILABLE", data: null });
    }

    const diagnostics = requestLog
      .map((line) => JSON.parse(line))
      .filter(({ event }) => event === "api.error.handled")
      .map(({ err }) => err.diagnostic);
    expect(diagnostics.filter(({ failureStage }) => failureStage === "queue")).toHaveLength(3);
    expect(diagnostics.filter(({ failureStage }) => failureStage === "query")).toHaveLength(5);

    const fresh = search();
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
