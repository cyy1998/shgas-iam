import { beforeEach, expect, test } from "bun:test";
import { createClientAdmin, createClientRepository } from "@backend/directory/client/admin";
import { publishUserDocument, readPublishedUserDocument } from "@backend/documents/core/testing";
import { evaluateUserDocumentAdmission } from "@backend/documents/core/testing/admission-evaluator";
import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import { UserDocumentFilterSchema } from "@backend/documents/core/user/query";
import { createSourceUnitOfWork } from "@backend/platform/db";
import {
  clients,
  organizationResponsibilityAssignments,
  organizations,
  userDocuments,
  users,
} from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedClient,
  seedDefaultOrganizationResponsibilityTypes,
  seedEmployment,
  seedOrganization,
  seedPosition,
  seedRole,
  seedRoleAssignment,
  testSsoPeppers,
} from "@backend/platform/db/testing/seed";
import type { AdminBindings } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { createClientAdmissionAdapter } from "@backend/surfaces/admin/routes/admin/client-admission/client-admission.adapter";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import {
  mountAdminRpc,
  readAdminResult,
  requestAdminMutation,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import {
  type ClientSsoConfig,
  ClientSsoConfigSchema,
  ClientSsoProtocol,
  CommonErrorCode,
  OidcClientType,
  OidcScope,
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationType,
  RoleAssignmentTargetType,
  RoleType,
  UserType,
} from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import pino from "pino";

const getPg = useDrizzlePostgresTestHarness();
beforeEach(async () => {
  await seedDefaultOrganizationResponsibilityTypes(getPg().db);
  await Promise.all(
    [
      { clientCode: "expense", clientName: "报销", clientSecret: "synthetic", extAttributes: {} },
      { clientCode: "admin-portal", clientName: "管理后台", clientSecret: "synthetic", extAttributes: {} },
      { clientCode: "unrelated", clientName: "其他应用", clientSecret: "synthetic", extAttributes: {} },
    ].map((values) => seedClient(getPg().db, values)),
  );
});

const logger = { bindings: () => ({}), error() {}, warn() {}, info() {} };
const expense = { clientCode: "expense" };

function app(
  roles = ["iam:admin"],
  invalidateClient: (clientCode: string) => Promise<void> = async () => {},
  requestLogger = logger,
) {
  const { db } = getPg();
  const { admission } = createClientAdmin({
    clientSsoSecretPeppers: testSsoPeppers,
    clientRepository: createClientRepository(db),
    uow: createSourceUnitOfWork(db, logger),
    clientCache: {
      invalidateRuntimeSnapshot: invalidateClient,
      invalidateClient: async () => undefined,
      invalidateUpdatedClient: async () => undefined,
    },
    admission: {
      evaluate: createApplicationAdmissionEvaluator(db).evaluate,
      validateFilter: (input) => UserDocumentFilterSchema.safeParse(input).data,
      adminClientCodes: ["admin-portal"],
    },
  });
  const app = new Hono<AdminBindings>();
  addTestAdminAuthorizationMiddleware(app, { roles });
  const boundLogger = Object.assign(pino({ enabled: false }), requestLogger);
  app.use("*", async (c, next) => {
    c.set("logger", boundLogger);
    await next();
  });
  mountAdminRpc(app, { clientAdmission: createClientAdmissionAdapter(admission).trpc });
  return app;
}

function detail(app: Pick<Hono, "request">, target = expense) {
  return requestAdminQuery(app, "admin.clientAdmission.detail", target);
}

function command(
  app: Pick<Hono, "request">,
  procedure: "save" | "preview" | "setEnabled",
  data: object,
  target = expense,
) {
  return requestAdminMutation(app, `admin.clientAdmission.${procedure}`, { ...target, data });
}

const allowedActions = { save: true, preview: true, setEnabled: true };

test("a rolled-back policy save hides database diagnostics from the response and request logs", async () => {
  const errors: unknown[] = [];
  let invalidations = 0;
  const application = app(
    ["iam:admin"],
    async () => {
      invalidations++;
    },
    {
      ...logger,
      error(fields?: unknown) {
        errors.push(fields);
      },
    },
  );
  const filter = { field: "username", op: "eq", value: "admission-private-rule" };
  await getPg().sql`
    create function admission_test_write_failure() returns trigger language plpgsql as $$
    begin
      raise exception using errcode = '22000', message = new.admission_filter->>'value';
    end $$`;
  try {
    await getPg().sql`
      create trigger admission_test_write_failure before update of admission_filter on client
      for each row execute function admission_test_write_failure()`;
    const failed = await command(application, "save", { filter });
    expect(failed.status).toBe(500);
    const response = await failed.json();
    expect(response).toMatchObject({ error: { data: { serviceCode: CommonErrorCode.InternalError } } });
    expect(JSON.stringify(response)).not.toContain(filter.value);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ errorMessage: "Client admission policy storage update failed" });
    expect(Bun.inspect(errors)).not.toContain(filter.value);
    expect(invalidations).toBe(0);
    const policy = await detail(application);
    expect(await readAdminResult(policy)).toEqual({ enabled: false, filter: null, allowedActions });
    const audit = await getPg().db.query.auditLogs.findMany({ where: { targetCode: "expense" } });
    expect(audit).toEqual([]);
  } finally {
    await getPg().sql`drop trigger if exists admission_test_write_failure on client`;
    await getPg().sql`drop function admission_test_write_failure()`;
  }
});

const formal = { field: "userType", op: "eq", value: UserType.Formal } as const;

test("invalid direct saves and previews leave a saved admission policy intact", async () => {
  const application = app();
  expect((await command(application, "save", { filter: formal })).status).toBe(200);
  for (const filter of [
    { or: Array(17).fill(formal) },
    { field: "username", op: "in", value: Array(501).fill("alice") },
    { field: "username", op: "in", value: Array.from({ length: 51 }, (_, i) => `user-${i}`) },
    { exists: { path: "employments", where: { field: "roles", op: "eq", value: "reader" } } },
  ]) {
    expect((await command(application, "save", { filter })).status).toBe(400);
    expect((await command(application, "preview", { filter, userId: 1 })).status).toBe(400);
  }
  expect(await readAdminResult(await detail(application))).toEqual({ enabled: false, filter: formal, allowedActions });
  expect(await getPg().db.query.auditLogs.findMany()).toHaveLength(1);
});

test("saving an application admission expression persists the policy while disabled and records redacted audit", async () => {
  const application = app();
  const initial = await detail(application);
  expect(initial.status).toBe(200);
  expect(await readAdminResult(initial)).toEqual({ enabled: false, filter: null, allowedActions });

  const saved = await command(application, "save", { filter: formal });
  expect(saved.status).toBe(200);
  expect(await readAdminResult(saved)).toEqual({ changed: true, result: { enabled: false, filter: formal } });

  const reopened = await detail(app());
  expect(await readAdminResult(reopened)).toEqual({ enabled: false, filter: formal, allowedActions });

  const audits = await getPg().db.query.auditLogs.findMany();
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({
    action: "admin.client.admission.save",
    targetCode: "expense",
    details: { changed: true, enabled: false },
  });
  expect(JSON.stringify(audits[0]?.details)).not.toContain(UserType.Formal);
  expect(JSON.stringify(audits[0]?.details)).not.toContain("userType");
});

test("full administrators can enable, disable and re-enable a saved condition for only the target application", async () => {
  const application = app();
  expect((await command(application, "setEnabled", { enabled: true })).status).toBe(400);

  const filter = { field: "username", op: "eq", value: "admission-condition-sentinel" };
  expect((await command(application, "save", { filter })).status).toBe(200);
  const before = await detail(application);
  expect(await readAdminResult(before)).toEqual({ enabled: false, filter, allowedActions });

  for (const enabled of [true, false, true]) {
    const update = await command(application, "setEnabled", { enabled });
    expect(update.status).toBe(200);
    expect(await readAdminResult(update)).toEqual({ changed: true, result: { enabled } });
    const updated = await detail(application);
    expect(await readAdminResult(updated)).toEqual({ enabled, filter, allowedActions });
  }

  const noChange = await requestAdminMutation(application, "admin.clientAdmission.setEnabled", {
    clientCode: "expense",
    data: { enabled: true },
  });
  expect(noChange.status).toBe(200);
  expect(await noChange.json()).toEqual({ result: { data: { changed: false, result: { enabled: true } } } });

  const unrelated = await requestAdminQuery(application, "admin.clientAdmission.detail", { clientCode: "unrelated" });
  expect(await readAdminResult(unrelated)).toEqual({ enabled: false, filter: null, allowedActions });
  const audits = await getPg().db.query.auditLogs.findMany({ orderBy: { id: "asc" } });
  expect(audits.map(({ action, targetCode }) => ({ action, targetCode }))).toEqual([
    { action: "admin.client.admission.save", targetCode: "expense" },
    ...Array.from({ length: 4 }, () => ({ action: "admin.client.admission.enabled", targetCode: "expense" })),
  ]);
  expect(audits.map(({ details }) => details)).toEqual([
    { changed: true, enabled: false, targetName: "报销" },
    { changed: true, enabled: true, targetName: "报销" },
    { changed: true, enabled: false, targetName: "报销" },
    { changed: true, enabled: true, targetName: "报销" },
    { changed: false, enabled: true, targetName: "报销" },
  ]);
});

test("a stored object without a valid condition cannot be enabled", async () => {
  await getPg()
    .db.update(clients)
    .set({ admissionFilter: { and: [] } })
    .where(eq(clients.clientCode, "expense"));
  expect((await command(app(), "setEnabled", { enabled: true })).status).toBe(400);
  const client = await getPg().db.query.clients.findFirst({ where: { clientCode: "expense" } });
  expect(client).toMatchObject({ admissionEnabled: false, admissionFilter: { and: [] } });
  const audits = await getPg().db.query.auditLogs.findMany();
  expect(audits).toHaveLength(0);
});

test("tRPC returns only trial status for an unsaved condition", async () => {
  const application = app();
  const trial = await requestAdminMutation(application, "admin.clientAdmission.preview", {
    clientCode: "expense",
    data: { userId: 1, filter: formal },
  });
  expect(trial.status).toBe(200);
  expect(await trial.json()).toEqual({ result: { data: { status: "unavailable" } } });
});

test("trial evaluation uses published facts and leaves the saved policy and audit unchanged", async () => {
  const user = await seedUser(getPg().db, { username: "alice", name: "Alice", userType: UserType.Formal });
  if (!user) throw new Error("User fixture unavailable");
  await publishUserDocument(getPg().db, user.id);
  await getPg().db.update(users).set({ userType: UserType.External }).where(eq(users.id, user.id));

  const application = app();
  const match = await command(application, "preview", { userId: user.id, filter: formal });
  expect(match.status).toBe(200);
  expect(await readAdminResult(match)).toEqual({ status: "match" });

  const external = { ...formal, value: UserType.External };
  const mismatch = await command(application, "preview", { userId: user.id, filter: external });
  expect(await readAdminResult(mismatch)).toEqual({ status: "no-match" });

  const unchanged = await detail(application);
  expect(await readAdminResult(unchanged)).toEqual({ enabled: false, filter: null, allowedActions });
  const audits = await getPg().db.query.auditLogs.findMany();
  expect(audits).toHaveLength(0);
});

test("trial evaluates independently scoped employments, role visibility, subtrees and nulls against published documents", async () => {
  await seedClient(getPg().db, {
    id: 10,
    clientCode: "other",
    clientName: "其他应用",
    clientSecret: "synthetic",
    extAttributes: {},
  });
  await Promise.all(
    [
      { id: 10, username: "two-employments", name: "Two employments" },
      { id: 11, username: "no-employments", name: "No employments" },
    ].map((values) => seedUser(getPg().db, values)),
  );
  await seedOrganization(getPg().db, { id: 10, orgCode: "FIN", orgName: "Finance", orgType: OrganizationType.Company });
  await seedOrganization(getPg().db, { id: 11, orgCode: "PAY", orgName: "Payroll", parentId: 10 });
  await seedOrganization(getPg().db, {
    id: 12,
    orgCode: "OPS",
    orgName: "Operations",
    orgType: OrganizationType.Company,
  });
  await Promise.all(
    [
      { id: 10, posCode: "PAYROLL", posName: "Payroll" },
      { id: 11, posCode: "APPROVER", posName: "Approver" },
    ].map((values) => seedPosition(getPg().db, values)),
  );
  await Promise.all(
    [
      { id: 10, userId: 10, posId: 10, orgId: 11, isPrimary: true, startTime: "2026-10-01" },
      { id: 11, userId: 10, posId: 11, orgId: 12, startTime: "2026-10-01" },
    ].map((values) => seedEmployment(getPg().db, values)),
  );
  const expense = await getPg().db.query.clients.findFirst({ columns: { id: true }, where: { clientCode: "expense" } });
  if (!expense) throw new Error("Expense client fixture unavailable");
  await Promise.all(
    [
      { id: 10, roleCode: "expense:approve", roleName: "Expense approver", clientId: expense.id },
      { id: 11, roleCode: "global:review", roleName: "Global reviewer", roleType: RoleType.Global as const },
      { id: 12, roleCode: "other:private", roleName: "Other private role", clientId: 10 },
    ].map((values) => seedRole(getPg().db, values)),
  );
  await Promise.all(
    [10, 11, 12].map((roleId) =>
      seedRoleAssignment(getPg().db, { roleId, targetType: RoleAssignmentTargetType.Employment, targetId: 11 }),
    ),
  );
  await getPg()
    .db.insert(organizationResponsibilityAssignments)
    .values([
      {
        employmentId: 11,
        typeCode: "head",
        openCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
        targetOrganizationId: 11,
        status: OrganizationResponsibilityAssignmentStatus.Enable,
        startTime: new Date("2026-10-01T00:00:00Z"),
      },
      {
        employmentId: 11,
        typeCode: "supervising",
        openCardinality: OrganizationResponsibilityAssignmentCardinality.Multiple,
        targetOrganizationId: 12,
        status: OrganizationResponsibilityAssignmentStatus.Enable,
        startTime: new Date("2026-10-01T00:00:00Z"),
      },
    ]);
  await publishUserDocument(getPg().db, 10, "1");
  await publishUserDocument(getPg().db, 11, "1");

  const application = app();
  async function preview(userId: number, filter: unknown, expected: "match" | "no-match") {
    const trial = await command(application, "preview", { userId, filter });
    expect(trial.status).toBe(200);
    expect(await readAdminResult(trial)).toEqual({ status: expected });
    const publication = await readPublishedUserDocument(getPg().db, userId);
    if (!publication) throw new Error("Expected a published user");
    expect(
      evaluateUserDocumentAdmission(
        { clientCode: "expense", subjectIdentifier: publication.subjectIdentifier, filter },
        publication,
      ),
    ).toBe(expected);
  }
  const hasEmployment = (where: unknown) => ({ exists: { path: "employments", where } });
  const orgSubtree = (code: string) => ({
    exists: { path: "organization.path", where: { field: "code", op: "eq", value: code } },
  });
  const finance = orgSubtree("FIN");
  const approver = { field: "position.code", op: "eq", value: "APPROVER" };
  const canReview = { field: "roles", op: "containsAll", value: ["expense:approve", "global:review"] };
  const privateRole = { field: "roles", op: "containsAny", value: ["other:private"] };
  const missingMobile = { field: "mobile", op: "eq", value: "13000000001" };
  await preview(10, hasEmployment({ and: [{ field: "isPrimary", op: "eq", value: false }, canReview] }), "match");
  await preview(10, hasEmployment({ and: [finance, approver, canReview] }), "no-match");
  await preview(10, { and: [hasEmployment(finance), hasEmployment({ and: [approver, canReview] })] }, "match");
  await preview(10, hasEmployment(orgSubtree("OPS")), "match");
  await preview(10, hasEmployment(privateRole), "no-match");
  await preview(10, { not: hasEmployment(privateRole) }, "match");
  await preview(10, missingMobile, "no-match");
  await preview(10, { not: missingMobile }, "match");
  await preview(11, { and: [{ not: missingMobile }, { not: hasEmployment(finance) }] }, "match");
  const head = { field: "type.code", op: "eq", value: "head" };
  const hasResponsibility = (where: unknown) => hasEmployment({ exists: { path: "responsibilities", where } });
  const responsibilityPath = (distanceToTarget: number) => ({
    exists: {
      path: "targetOrganization.path",
      where: {
        and: [
          { field: "code", op: "eq", value: "FIN" },
          { field: "distanceToTarget", op: "eq", value: distanceToTarget },
        ],
      },
    },
  });
  await preview(10, hasResponsibility({ and: [head, responsibilityPath(1)] }), "match");
  await preview(10, hasResponsibility({ and: [head, responsibilityPath(0)] }), "no-match");
  await preview(
    10,
    hasResponsibility({
      and: [head, { field: "targetOrganization.code", op: "eq", value: "OPS" }],
    }),
    "no-match",
  );

  expect((await command(application, "save", { filter: hasEmployment(finance) })).status).toBe(200);
  await getPg().db.update(organizations).set({ orgCode: "FIN-NEW" }).where(eq(organizations.id, 10));
  await preview(10, hasEmployment(finance), "match");
  await publishUserDocument(getPg().db, 10, "2");
  await preview(10, hasEmployment(finance), "no-match");
  await getPg().db.update(organizations).set({ orgCode: "FIN" }).where(eq(organizations.id, 12));
  await publishUserDocument(getPg().db, 10, "3");
  const reopened = await detail(application);
  expect(await readAdminResult(reopened)).toEqual({ enabled: false, filter: hasEmployment(finance), allowedActions });
  await preview(10, hasEmployment(finance), "match");
});

test("HR cannot manage admission and full administrators cannot configure a management Client", async () => {
  const hr = app(["iam:hr-admin"]);
  const manage = app();
  for (const [application, target, status] of [
    [hr, expense, 403],
    [manage, { clientCode: "admin-portal" }, 404],
  ] as const) {
    expect((await detail(application, target)).status).toBe(status);
    expect((await command(application, "save", { filter: formal }, target)).status).toBe(status);
    expect((await command(application, "preview", { userId: 1, filter: formal }, target)).status).toBe(status);
    expect((await command(application, "setEnabled", { enabled: true }, target)).status).toBe(status);
  }
  const hrRpc = await requestAdminMutation(hr, "admin.clientAdmission.setEnabled", {
    clientCode: "expense",
    data: { enabled: false },
  });
  expect(hrRpc.status).toBe(403);
  const audits = await getPg().db.query.auditLogs.findMany();
  expect(audits).toHaveLength(0);
});

test("an absent, tombstoned or invalid publication is temporarily unavailable, even if a condition could match", async () => {
  const user = await seedUser(getPg().db, { username: "alice", name: "Alice" });
  if (!user) throw new Error("User fixture unavailable");
  const application = app();
  const input = { userId: user.id, filter: formal };
  const missing = await command(application, "preview", input);
  expect(await readAdminResult(missing)).toEqual({ status: "unavailable" });

  const metadata = {
    userId: user.id,
    subjectIdentifier: user.subjectIdentifier,
    schemaVersion: 2,
    sourceVersion: "1",
    requestedVersion: "1",
    publishedAt: new Date("2026-11-01T00:00:00Z"),
  };
  await getPg()
    .db.insert(userDocuments)
    .values({ ...metadata, searchVisible: false });
  const tombstoned = await command(application, "preview", input);
  expect(await readAdminResult(tombstoned)).toEqual({ status: "unavailable" });

  await publishUserDocument(getPg().db, user.id, "2");
  await getPg()
    .db.update(userDocuments)
    .set({ roleKeys: ["drift"] })
    .where(eq(userDocuments.userId, user.id));
  const drifted = await command(application, "preview", input);
  expect(await readAdminResult(drifted)).toEqual({ status: "match" });

  await getPg()
    .db.update(userDocuments)
    .set({ publicEmployments: [{}], employmentRoles: { global: [[]], clients: {} } })
    .where(eq(userDocuments.userId, user.id));
  const invalid = await command(application, "preview", input);
  expect(await readAdminResult(invalid)).toEqual({ status: "unavailable" });
});

test("an invalidation failure preserves a successful policy save and its redacted audit", async () => {
  let invalidations = 0;
  const application = app(undefined, async (clientCode) => {
    expect(clientCode).toBe("expense");
    invalidations++;
    throw new Error("Test snapshot unavailable");
  });
  const result = await command(application, "save", { filter: formal });
  expect(result.status).toBe(200);
  expect(await readAdminResult(result)).toEqual({ changed: true, result: { enabled: false, filter: formal } });
  expect(invalidations).toBe(1);
  const reopened = await detail(application);
  expect(await readAdminResult(reopened)).toEqual({ enabled: false, filter: formal, allowedActions });
  const audits = await getPg().db.query.auditLogs.findMany();
  expect(audits).toHaveLength(1);
  expect(audits[0]?.details).toMatchObject({ changed: true, enabled: false });
});

test("admission save and toggle succeed for a client row with legacy ssoConfig", async () => {
  const legacySsoConfig = {
    protocol: ClientSsoProtocol.Oidc,
    clientType: OidcClientType.Confidential,
    redirectUris: ["https://example.test/callback#"],
    postLogoutRedirectUris: [],
    allowedScopes: [OidcScope.OpenId],
  } satisfies ClientSsoConfig;
  expect(ClientSsoConfigSchema.safeParse(legacySsoConfig).success).toBe(false);
  await getPg().db.update(clients).set({ ssoConfig: legacySsoConfig }).where(eq(clients.clientCode, "expense"));

  const invalidated: string[] = [];
  const application = app(["iam:admin"], async (clientCode) => {
    invalidated.push(clientCode);
  });

  const saved = await command(application, "save", { filter: formal });
  expect(saved.status).toBe(200);
  expect(await readAdminResult(saved)).toEqual({ changed: true, result: { enabled: false, filter: formal } });

  const enabled = await command(application, "setEnabled", { enabled: true });
  expect(enabled.status).toBe(200);
  expect(await readAdminResult(enabled)).toEqual({ changed: true, result: { enabled: true } });

  const disabled = await command(application, "setEnabled", { enabled: false });
  expect(disabled.status).toBe(200);
  expect(await readAdminResult(disabled)).toEqual({ changed: true, result: { enabled: false } });

  expect(invalidated).toEqual(["expense", "expense", "expense"]);
  const reopened = await detail(application);
  expect(await readAdminResult(reopened)).toEqual({ enabled: false, filter: formal, allowedActions });
  const stored = await getPg().db.query.clients.findFirst({ where: { clientCode: "expense" } });
  expect(stored?.ssoConfig).toEqual(legacySsoConfig);
  const audits = await getPg().db.query.auditLogs.findMany({ orderBy: { id: "asc" } });
  expect(audits.map(({ action, details }) => ({ action, details }))).toEqual([
    { action: "admin.client.admission.save", details: { changed: true, enabled: false, targetName: "报销" } },
    { action: "admin.client.admission.enabled", details: { changed: true, enabled: true, targetName: "报销" } },
    { action: "admin.client.admission.enabled", details: { changed: true, enabled: false, targetName: "报销" } },
  ]);
});
