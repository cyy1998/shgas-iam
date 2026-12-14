import { expect, test } from "bun:test";
import createApp from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import appConfig from "@backend/surfaces/integration/app.config";
import pino from "pino";
import { INTERNAL_QUERY_POOL_MAX, INTERNAL_STATEMENT_TIMEOUT_MS } from "../database-pool-limits";
import { createPublicDelegationRoute } from "../routes/delegations/delegation.index";
import { createInternalHandlerBudget, INTERNAL_HANDLER_TIMEOUT_MS } from "../routes/internal/_handler-budget";
import { createInternalAuthzRoute } from "../routes/internal/authz";
import { createDelegationRoute } from "../routes/internal/delegation/delegation.index";
import { createOrganizationRoute } from "../routes/internal/organization/organization.index";
import { createUserRoute } from "../routes/internal/user/user.index";
import { createProbeRoutes } from "../routes/probes";

test("production query statements time out before the HTTP handler budget", () => {
  expect(INTERNAL_STATEMENT_TIMEOUT_MS).toBe(2_000);
  expect(INTERNAL_HANDLER_TIMEOUT_MS).toBe(5_000);
});

test("OpenAPI covers the standalone probes, M2M contracts and root-only personal delegation", async () => {
  const unused = () => {
    throw new Error("OpenAPI must not execute a route handler");
  };
  const logger = pino({ enabled: false });
  const internal = createRouter()
    .basePath("/internal")
    .route(
      "/",
      createOrganizationRoute({
        organizationsSearchDsl: unused,
        organizationGetByCode: unused,
        organizationUpdate: unused,
        purveyorRegister: unused,
      }),
    )
    .route("/", createUserRoute({ userInfo: unused, usersSearchDsl: unused, contactRegister: unused }))
    .route(
      "/",
      createDelegationRoute({
        clientDelegationsResolve: unused,
        clientDelegationsQuery: unused,
        clientDelegationUpdate: unused,
        clientDelegationSet: unused,
      }),
    );
  const router = createRouter()
    .route("/", createProbeRoutes(unused, unused))
    .route("/", createInternalAuthzRoute(unused, logger))
    .route("/", internal)
    .route(
      "/",
      createPublicDelegationRoute(
        {
          create: unused,
          search: unused,
          update: unused,
          userChoices: unused,
          clientChoices: unused,
          organizationChoices: unused,
        },
        unused,
      ),
    );
  const app = createApp(appConfig, {
    env: { NODE_ENV: "test" },
    logger,
    routes: { "./src/routes/integration/integration.index.ts": { default: router } },
    middlewares: {},
  });
  const response = await app.request("/doc");
  const doc = await response.json();
  expect(response.status).toBe(200);
  expect(doc).toMatchObject({
    openapi: "3.1.0",
    info: { title: "IAM Integration API" },
    components: {
      securitySchemes: {
        InternalApiSecret: { type: "apiKey", in: "header", name: "apikey" },
        IamRootSessionAuthorization: { type: "apiKey", in: "header", name: "Authorization" },
        IamRootSessionCookie: { type: "apiKey", in: "cookie", name: "global_session" },
      },
    },
  });

  const internalSecurity = { security: [{ InternalApiSecret: [] }] };
  const personal = {
    description: expect.stringContaining("Client: iam"),
    security: [{ IamRootSessionAuthorization: [] }, { IamRootSessionCookie: [] }],
  };
  expect(doc.paths).toMatchObject({
    "/health": { get: expect.any(Object) },
    "/ready": { get: expect.any(Object) },
    "/internal/authz": { get: internalSecurity },
    "/internal/users/{username}": { get: internalSecurity },
    "/internal/users/search-dsl": { post: internalSecurity },
    "/internal/users/purveyor/contacts": { post: internalSecurity },
    "/internal/organizations/{orgCode}": { get: internalSecurity, put: internalSecurity },
    "/internal/organizations/search-dsl": { post: internalSecurity },
    "/internal/organizations/purveyors": { post: internalSecurity },
    "/internal/delegations": { post: internalSecurity },
    "/internal/delegations/{id}": { patch: internalSecurity },
    "/internal/delegations/search": { post: internalSecurity },
    "/internal/delegations/resolve": { post: internalSecurity },
    "/delegations": { post: personal },
    "/delegations/{id}": { patch: personal },
    "/delegations/search": { post: personal },
    "/delegations/choices/users": { get: personal },
    "/delegations/choices/clients": { get: personal },
    "/delegations/choices/organizations": { get: personal },
  });
  expect(doc.paths["/internal/authz"].get.responses["200"].headers).toMatchObject({
    "X-Client-Info": { schema: { type: "string" } },
  });
  expect(doc.paths["/delegations"].post.requestBody.content["application/json"].schema.properties).not.toHaveProperty(
    "delegatorUsername",
  );
  expect(doc.paths["/internal/organizations/{orgCode}"].get.responses["503"]).toMatchObject({
    content: { "application/json": { schema: expect.any(Object) } },
  });
});

test("expired queue entries never start and the running query keeps its slot until it settles", async () => {
  const run = createInternalHandlerBudget(50);
  const running = Promise.withResolvers<void>();
  const occupied = Promise.withResolvers<void>();
  const started: string[] = [];
  const deadline = (stage: "queue" | "query") => new Error(stage);
  const request = (id: string) =>
    run(async (startQuery) => {
      startQuery();
      started.push(id);
      if (started.length === INTERNAL_QUERY_POOL_MAX) occupied.resolve();
      if (id.startsWith("active")) await running.promise;
      return id;
    }, deadline);

  const active = Promise.allSettled(
    Array.from({ length: INTERNAL_QUERY_POOL_MAX }, (_, index) => request(`active-${index}`)),
  );
  try {
    await Promise.race([occupied.promise, active]);
    const queued = Promise.allSettled([request("queued-detail"), request("queued-search")]);
    expect(await active).toEqual(
      Array.from({ length: INTERNAL_QUERY_POOL_MAX }, () => ({ status: "rejected", reason: new Error("query") })),
    );
    expect(await queued).toEqual([
      { status: "rejected", reason: new Error("queue") },
      { status: "rejected", reason: new Error("queue") },
    ]);
    expect(started).toEqual(Array.from({ length: INTERNAL_QUERY_POOL_MAX }, (_, index) => `active-${index}`));
    const fresh = request("fresh");
    running.resolve();
    expect(await fresh).toBe("fresh");
    expect(started.at(-1)).toBe("fresh");
  } finally {
    running.resolve();
    await active;
  }
});
