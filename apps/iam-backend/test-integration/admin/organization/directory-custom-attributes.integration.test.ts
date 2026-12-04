import { expect, test } from "bun:test";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "@backend/documents/core/organization";
import {
  createOrganizationDocumentProcessor,
  createOrganizationDocumentVerifier,
  type OrganizationOutboxJobPayload,
  type OrganizationRebuildJobPayload,
} from "@backend/documents/core/organization/worker";
import {
  auditLogs,
  organizationDocumentOutboxEntries,
  organizationResponsibilityAssignments,
  userDocumentOutboxEntries,
} from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedEmployment, seedUser } from "@backend/platform/db/testing/seed";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAdminApiRepositories } from "@backend/surfaces/admin/composition/repositories";
import { createAdminApiUnitOfWork } from "@backend/surfaces/admin/composition/tx";
import { createCustomAttributeAdapter } from "@backend/surfaces/admin/routes/admin/custom-attribute/custom-attribute.adapter";
import { createOrganizationAdapter } from "@backend/surfaces/admin/routes/admin/organization/organization.adapter";
import { createPositionAdapter } from "@backend/surfaces/admin/routes/admin/position/position.adapter";
import { createAdminAuthorizationContextHandler } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.context";
import { createCustomAttributeDefinitionService } from "@backend/surfaces/admin/services/custom-attribute/custom-attribute.service";
import { createOrganizationService } from "@backend/surfaces/admin/services/organization/organization.service";
import { createPositionService } from "@backend/surfaces/admin/services/position/position.service";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import {
  mountAdminRpc,
  readAdminError,
  readAdminResult,
  requestAdminMutation,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import {
  EmploymentStatus,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationResponsibilityTypeCode,
  OrganizationType,
  PositionStatus,
} from "@iam/contracts-core";
import { asc } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { createTestAdminPolicy, seedHrActor } from "../support/admin-harness";

import { createUserDocumentPublicationFixture } from "../support/user-document-workflow";

const getHarness = useDrizzlePostgresTestHarness();

function createTestApp(hrActor?: Awaited<ReturnType<typeof seedHrActor>>) {
  const repositories = createAdminApiRepositories(getHarness().db);
  const logger = { info() {}, warn() {}, error() {} };
  const deferJobs = { enqueueOutboxEntries: async () => ({ enqueued: 0 }) };
  const uow = createAdminApiUnitOfWork({
    db: getHarness().db,
    logger,
    clock: { nowDate: () => new Date("2026-11-22T00:00:00Z") },
    userDocumentJobProducer: deferJobs,
    organizationDocumentJobProducer: deferJobs,
  });
  const organization = createOrganizationService({
    organizationRepository: repositories.organization,
    customAttributeDefinitions: repositories.customAttribute,
    responsibilityReader: repositories.organizationResponsibility,
    uow: mapUnitOfWork(uow, (tx) => ({
      organizationRepository: tx.repositories.organization,
      customAttributeDefinitions: tx.repositories.customAttribute,
      auditService: tx.auditService,
      responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
      userDocumentInvalidation: tx.userDocumentInvalidation,
      organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
    })),
  });
  const position = createPositionService({
    positionRepository: repositories.position,
    customAttributeDefinitions: repositories.customAttribute,
    uow: mapUnitOfWork(uow, (tx) => ({
      positionRepository: tx.repositories.position,
      customAttributeDefinitions: tx.repositories.customAttribute,
      auditService: tx.auditService,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });
  const definitions = createCustomAttributeAdapter(
    createCustomAttributeDefinitionService({
      reader: repositories.customAttribute,
      uow: mapUnitOfWork(uow, (tx) => ({
        definitions: tx.repositories.customAttribute,
        audit: tx.auditService,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
      })),
    }),
  );
  const app = new Hono();
  app.onError(createErrorHandler(logger));
  addTestAdminAuthorizationMiddleware(app, hrActor?.roles ?? ["iam:admin"], hrActor);
  if (hrActor !== undefined) {
    app.use("*", createAdminAuthorizationContextHandler(createTestAdminPolicy(getHarness().db)));
  }
  const organizationAdapter = createOrganizationAdapter({ organizationService: organization });
  const positionAdapter = createPositionAdapter({ positionService: position });
  mountAdminRpc(app, {
    organization: organizationAdapter.organizationAdminRouter,
    position: positionAdapter.positionAdminRouter,
    customAttribute: definitions.trpc,
  });
  return app;
}

function resourceInput(entityType: AttributeEntity, code: string) {
  return entityType === "organization" ? { orgCode: code } : { posCode: code };
}

function readResource(app: Hono, entityType: AttributeEntity, code: string) {
  return requestAdminQuery(app, `admin.${entityType}.detail`, resourceInput(entityType, code));
}

function updateResource(app: Hono, entityType: AttributeEntity, code: string, data: object) {
  return requestAdminMutation(app, `admin.${entityType}.update`, { ...resourceInput(entityType, code), data });
}

test("organization and position keep independent definitions and return their own values through Admin detail", async () => {
  const app = createTestApp();
  for (const [entityType, valueType] of [
    ["organization", "text"],
    ["position", "number"],
  ] as const) {
    await defineGrade(app, entityType, valueType);
  }
  const organization = await requestAdminMutation(app, "admin.organization.create", {
    orgCode: "ORG",
    orgName: "Organization",
    orgType: OrganizationType.Department,
    customAttributes: { grade: "A" },
  });
  expect(organization.status).toBe(200);
  const position = await requestAdminMutation(app, "admin.position.create", {
    posCode: "POS",
    posName: "Position",
    status: PositionStatus.Enable,
    customAttributes: { grade: 0 },
  });
  expect(position.status).toBe(200);
  const orgDetail = await requestAdminQuery(app, "admin.organization.detail", { orgCode: "ORG" });
  expect(orgDetail.status).toBe(200);
  expect(await readAdminResult(orgDetail)).toMatchObject({ customAttributes: { grade: "A" } });
  const posDetail = await requestAdminQuery(app, "admin.position.detail", { posCode: "POS" });
  expect(posDetail.status).toBe(200);
  expect(await readAdminResult(posDetail)).toMatchObject({ customAttributes: { grade: 0 } });
});

const entries = [
  {
    entityType: "organization",
    code: "ORG",
    nameKey: "orgName",
    initialName: "Organization",
    create: { orgCode: "ORG", orgName: "Organization", orgType: OrganizationType.Department },
  },
  {
    entityType: "position",
    code: "POS",
    nameKey: "posName",
    initialName: "Position",
    create: { posCode: "POS", posName: "Position", status: PositionStatus.Enable },
  },
] as const;

type AttributeEntity = "organization" | "position";

async function defineGrade(app: Hono, entityType: AttributeEntity, valueType: "text" | "number" = "text") {
  const response = await requestAdminMutation(app, "admin.customAttribute.create", {
    entityType,
    code: "grade",
    displayName: "Grade",
    valueType,
  });
  expect(response.status).toBe(200);
}

async function setGradeEnabled(app: Hono, entityType: AttributeEntity, enabled: boolean) {
  const response = await requestAdminMutation(app, "admin.customAttribute.setEnabled", {
    entityType,
    code: "grade",
    enabled,
  });
  expect(response.status).toBe(200);
}

async function committedChanges() {
  const [audits, organizationChanges, userChanges] = await Promise.all([
    getHarness().db.select().from(auditLogs).orderBy(asc(auditLogs.id)),
    getHarness().db.select().from(organizationDocumentOutboxEntries),
    getHarness().db.select().from(userDocumentOutboxEntries),
  ]);
  return { audits, organizationChanges, userChanges };
}

test.each(entries)(
  "manages optional $entityType values through definition lifecycle and saves redacted change summaries",
  async (entry) => {
    const app = createTestApp();
    const { entityType, code, nameKey } = entry;
    const old = await requestAdminMutation(app, `admin.${entityType}.create`, entry.create);
    expect(old.status).toBe(200);
    await defineGrade(app, entityType);
    const original = await readResource(app, entityType, code);
    expect(await readAdminResult(original)).toMatchObject({ customAttributes: {} });

    const empty = await updateResource(app, entityType, code, { customAttributes: {} });
    expect(empty.status).toBe(400);
    expect(await readAdminError(empty)).toMatchObject({
      serviceMessage: entityType === "organization" ? "至少提交一个组织更新字段" : "至少提交一个岗位更新字段",
    });
    const rejected = await updateResource(app, entityType, code, {
      [nameKey]: "Rejected name",
      customAttributes: { grade: false },
    });
    expect(rejected.status).toBe(400);
    const update = await updateResource(app, entityType, code, {
      [nameKey]: "Renamed",
      customAttributes: { grade: "private-grade" },
    });
    expect(await readAdminResult(update)).toMatchObject({ changed: true });
    const persisted = await readResource(app, entityType, code);
    expect(await readAdminResult(persisted)).toMatchObject({
      [nameKey]: "Renamed",
      customAttributes: { grade: "private-grade" },
    });
    const changed = await committedChanges();
    expect(changed.userChanges).toMatchObject([{ source: { change: { kind: entityType } } }]);
    if (entityType === "organization") {
      expect(changed.organizationChanges).toHaveLength(2);
      expect(changed.organizationChanges.map(({ scope }) => scope)).toEqual(
        expect.arrayContaining(["self", "subtree"]),
      );
    }
    const same = await updateResource(app, entityType, code, { customAttributes: { grade: "private-grade" } });
    expect(await readAdminResult(same)).toMatchObject({ changed: false });
    expect(await committedChanges()).toEqual(changed);

    await setGradeEnabled(app, entityType, false);
    const disabled = await readResource(app, entityType, code);
    expect(await readAdminResult(disabled)).toMatchObject({ customAttributes: {}, customAttributeDefinitions: [] });
    expect((await updateResource(app, entityType, code, { customAttributes: { grade: "replacement" } })).status).toBe(
      400,
    );
    expect((await updateResource(app, entityType, code, { [nameKey]: "Ordinary edit" })).status).toBe(200);
    await setGradeEnabled(app, entityType, true);
    const enabled = await readResource(app, entityType, code);
    expect(await readAdminResult(enabled)).toMatchObject({
      [nameKey]: "Ordinary edit",
      customAttributes: { grade: "private-grade" },
    });
    const beforeClear = await committedChanges();
    const cleared = await updateResource(app, entityType, code, { customAttributes: { grade: null } });
    expect(await readAdminResult(cleared)).toMatchObject({ changed: true });
    const current = await readResource(app, entityType, code);
    expect(await readAdminResult(current)).toMatchObject({ customAttributes: {} });

    const { audits, organizationChanges } = await committedChanges();
    if (entityType === "organization") {
      const knownIds = new Set(beforeClear.organizationChanges.map(({ id }) => id));
      expect(organizationChanges.filter(({ id }) => !knownIds.has(id))).toMatchObject([{ scope: "self" }]);
    }
    const valueAudit = audits.filter(
      ({ action, details }) =>
        action === `admin.${entityType}.update` &&
        details !== null &&
        typeof details === "object" &&
        Object.hasOwn(details, "customAttributeChanges"),
    );
    expect(valueAudit).toMatchObject([
      {
        actorUserId: 1,
        targetCode: code,
        details: { customAttributeChanges: [{ attributeCode: "grade", action: "set" }] },
      },
      {
        actorUserId: 1,
        targetCode: code,
        details: { customAttributeChanges: [{ attributeCode: "grade", action: "clear" }] },
      },
    ]);
    expect(JSON.stringify(audits)).not.toContain("private-grade");
  },
);

test("republishes attributes for direct employments and responsibility holders after values and definitions change", async () => {
  const app = createTestApp();
  for (const [entityType, valueType] of [
    ["organization", "number"],
    ["position", "boolean"],
  ] as const) {
    const defined = await requestAdminMutation(app, "admin.customAttribute.create", {
      entityType,
      valueType,
      code: "grade",
      displayName: "Grade",
    });
    expect(defined.status).toBe(200);
  }

  for (const org of [
    { orgCode: "ORG", orgName: "Organization" },
    { orgCode: "CHILD", orgName: "Child", parentCode: "ORG" },
  ]) {
    const created = await requestAdminMutation(app, "admin.organization.create", {
      ...org,
      orgType: OrganizationType.Department,
    });
    expect(created.status).toBe(200);
  }
  for (const posCode of ["POS", "OTHER"]) {
    const created = await requestAdminMutation(app, "admin.position.create", {
      posCode,
      posName: posCode,
      status: PositionStatus.Enable,
    });
    expect(created.status).toBe(200);
  }
  const root = await getHarness().db.query.organizations.findFirst({ where: { orgCode: "ORG" } });
  const child = await getHarness().db.query.organizations.findFirst({ where: { orgCode: "CHILD" } });
  const pos = await getHarness().db.query.positions.findFirst({ where: { posCode: "POS" } });
  const otherPos = await getHarness().db.query.positions.findFirst({ where: { posCode: "OTHER" } });
  if (!root || !child || !pos || !otherPos) throw new Error("Missing directory fixtures");
  const { db } = getHarness();
  const direct = await seedUser(db, { username: "direct", name: "Direct" });
  const descendant = await seedUser(db, { username: "descendant", name: "Descendant" });
  const samePosition = await seedUser(db, { username: "same-position", name: "Same position" });
  const tenure = { startTime: "2026-01-01", status: EmploymentStatus.Enable };
  await seedEmployment(db, { ...tenure, userId: direct.id, orgId: root.id, posId: pos.id });
  const responsibilityHolder = await seedEmployment(db, {
    ...tenure,
    userId: samePosition.id,
    orgId: child.id,
    posId: pos.id,
  });
  const descendantHolder = await seedEmployment(db, {
    ...tenure,
    userId: descendant.id,
    orgId: child.id,
    posId: otherPos.id,
  });
  await getHarness()
    .db.insert(organizationResponsibilityAssignments)
    .values([
      {
        employmentId: responsibilityHolder.id,
        targetOrganizationId: root.id,
        typeCode: OrganizationResponsibilityTypeCode.Head,
        status: OrganizationResponsibilityAssignmentStatus.Enable,
        startTime: new Date("2026-01-01T00:00:00Z"),
      },
      {
        employmentId: descendantHolder.id,
        targetOrganizationId: child.id,
        typeCode: OrganizationResponsibilityTypeCode.Head,
        status: OrganizationResponsibilityAssignmentStatus.Enable,
        startTime: new Date("2026-01-01T00:00:00Z"),
      },
    ]);

  const user = createUserDocumentPublicationFixture(getHarness().db);
  const sourceJobs: OrganizationOutboxJobPayload[] = [];
  const rebuildJobs: OrganizationRebuildJobPayload[] = [];
  const processor = createOrganizationDocumentProcessor({
    db: getHarness().db,
    jobProducer: {
      async enqueueOutboxEntries(payloads) {
        sourceJobs.push(...payloads);
        return { enqueued: payloads.length };
      },
      async enqueueRebuilds(payloads) {
        rebuildJobs.push(...payloads);
        return { enqueued: payloads.length };
      },
    },
  });
  const org = createOrganizationDocumentQueryService({
    repository: createOrganizationDocumentQueryRepository(getHarness().db),
  });
  async function publishOrganizations(expectedOutboxCount?: number) {
    const report = await processor.repairFailedOrStale({ staleBefore: new Date(0), limit: 20 });
    expect(report.failed).toBe(0);
    if (expectedOutboxCount !== undefined) expect(report.outbox.selected).toBe(expectedOutboxCount);
    for (const payload of sourceJobs.splice(0)) await processor.processOutbox(payload);
    const targets = new Set<number>();
    for (const payload of rebuildJobs.splice(0)) {
      await processor.processRebuild(payload);
      targets.add(payload.organizationId);
    }
    return [...targets].sort((a, b) => a - b);
  }
  await publishOrganizations();

  // Existing assignment changes seed a published version before the first attribute write.
  await getHarness()
    .db.insert(userDocumentOutboxEntries)
    .values(
      [direct, descendant, samePosition].map(({ id }) => ({
        id: crypto.randomUUID(),
        source: { change: { kind: "employment", userId: id } },
      })),
    );
  await user.publishPending();
  const holderSubjectIdentifier = samePosition.subjectIdentifier;
  function readResponsibilityTarget() {
    const record = user.facts.get(holderSubjectIdentifier);
    const target =
      record?.kind === "document" ? record.facts.employments[0]?.responsibilities[0]?.targetOrganization : undefined;
    if (!target) throw new Error("Missing published responsibility target");
    return target;
  }
  async function readPublished() {
    const [organization, direct] = await Promise.all([org.getByCode("ORG"), user.get("direct")]);
    const employment = direct.employments?.[0];
    return {
      organization: organization.customAttributes,
      employmentOrganization: employment?.organization?.customAttributes,
      employmentPosition: employment?.position?.customAttributes,
    };
  }
  const old = await readPublished();
  expect(readResponsibilityTarget()).not.toHaveProperty("customAttributes");
  const oldChild = await user.get("descendant");

  const organization = await updateResource(app, "organization", "ORG", { customAttributes: { grade: 0 } });
  expect(organization.status).toBe(200);
  const current = await requestAdminQuery(app, "admin.organization.detail", { orgCode: "ORG" });
  expect(await readAdminResult(current)).toMatchObject({ customAttributes: { grade: 0 } });
  expect(await readPublished()).toEqual(old);

  const updatedOrganizations = await publishOrganizations();
  const updatedOrganizationHolders = await user.publishPending();
  expect(updatedOrganizations).toEqual([root.id]);
  expect(updatedOrganizationHolders).toEqual([direct.id, samePosition.id]);
  expect(readResponsibilityTarget()).toMatchObject({ code: "ORG", customAttributes: { grade: 0 } });
  const updatedOrganization = await readPublished();
  expect(updatedOrganization).toEqual({
    ...old,
    organization: { grade: 0 },
    employmentOrganization: { grade: 0 },
  });

  const position = await updateResource(app, "position", "POS", { customAttributes: { grade: false } });
  expect(position.status).toBe(200);
  expect(await readPublished()).toEqual(updatedOrganization);
  expect(await user.publishPending()).toEqual([direct.id, samePosition.id]);
  const updated = await readPublished();
  expect(updated).toEqual({ ...updatedOrganization, employmentPosition: { grade: false } });
  const publishedDirect = await user.get("direct");
  expect(publishedDirect.employments?.[0]?.organization?.path?.[0]).not.toHaveProperty("customAttributes");
  const secondHolder = await user.get("same-position");
  expect(secondHolder.employments?.[0]?.position?.customAttributes).toEqual({ grade: false });
  expect(secondHolder.employments?.[0]?.organization).not.toHaveProperty("customAttributes");
  expect(secondHolder.employments?.[0]?.responsibilities?.[0]?.targetOrganization).not.toHaveProperty(
    "customAttributes",
  );
  expect(await user.get("descendant")).toEqual(oldChild);

  await setGradeEnabled(app, "organization", false);
  expect(await readPublished()).toEqual(updated);
  const disabledOrganizations = await publishOrganizations(1);
  const disabledOrganizationHolders = await user.publishPending();
  expect(disabledOrganizations).toEqual([root.id]);
  expect(disabledOrganizationHolders).toEqual([direct.id, samePosition.id]);
  expect(readResponsibilityTarget()).not.toHaveProperty("customAttributes");
  expect(await readPublished()).toEqual({ ...old, employmentPosition: { grade: false } });

  await setGradeEnabled(app, "position", false);
  expect(await user.publishPending()).toEqual([direct.id, samePosition.id]);
  expect(await readPublished()).toEqual(old);

  await setGradeEnabled(app, "organization", true);
  await setGradeEnabled(app, "position", true);
  await setGradeEnabled(app, "organization", true);
  await publishOrganizations(1);
  await user.publishPending();
  expect(await readPublished()).toEqual(updated);
  expect(readResponsibilityTarget().customAttributes).toEqual({ grade: 0 });

  const clearedOrganization = await updateResource(app, "organization", "ORG", { customAttributes: { grade: null } });
  const clearedPosition = await updateResource(app, "position", "POS", { customAttributes: { grade: null } });
  expect(clearedOrganization.status).toBe(200);
  expect(clearedPosition.status).toBe(200);
  expect(await readPublished()).toEqual(updated);
  await publishOrganizations();
  await user.publishPending();
  expect(await readPublished()).toEqual(old);
  expect(readResponsibilityTarget()).not.toHaveProperty("customAttributes");

  // A lifecycle event with no stored values is still a completed, verifiable receipt.
  await setGradeEnabled(app, "organization", false);
  const emptyOrganizations = await publishOrganizations(1);
  const emptyUsers = await user.publishPending();
  expect(emptyOrganizations).toEqual([]);
  expect(emptyUsers).toEqual([]);
  const verification = await createOrganizationDocumentVerifier({ db: getHarness().db }).verify();
  expect(verification.status).toBe("passed");
});

test("rolls back a definition change when either document source cannot be recorded", async () => {
  const app = createTestApp();
  await defineGrade(app, "organization");
  const change = { entityType: "organization", code: "grade", enabled: false };
  const before = await committedChanges();

  for (const table of ["user_document_outbox", "organization_document_outbox"]) {
    await getHarness()
      .sql`ALTER TABLE ${getHarness().sql(table)} ADD CONSTRAINT fail_test_definition_work CHECK (false) NOT VALID`;
    try {
      const failed = await requestAdminMutation(app, "admin.customAttribute.setEnabled", change);
      expect(failed.status).toBe(500);
    } finally {
      await getHarness().sql`ALTER TABLE ${getHarness().sql(table)} DROP CONSTRAINT fail_test_definition_work`;
    }
    expect(await committedChanges()).toEqual(before);
    const listed = await requestAdminQuery(app, "admin.customAttribute.list", { entityType: "organization" });
    expect(await readAdminResult(listed)).toMatchObject([{ code: "grade", enabled: true }]);
  }
});

test("HR keeps ordinary in-scope organization access while Admin reserves attribute values and definitions", async () => {
  const full = createTestApp();
  for (const { entityType, create } of entries) {
    await defineGrade(full, entityType);
    const made = await requestAdminMutation(full, `admin.${entityType}.create`, {
      ...create,
      customAttributes: { grade: "private-grade" },
    });
    expect(made.status).toBe(200);
  }
  const existing = await requestAdminQuery(full, "admin.organization.detail", { orgCode: "ORG" });
  const { id } = z.object({ id: z.number() }).parse(await readAdminResult(existing));
  const hr = createTestApp(await seedHrActor(getHarness().db, [id]));
  for (const { entityType, code, nameKey } of entries) {
    const detail = await readResource(hr, entityType, code);
    expect(detail.status).toBe(200);
    const data = z.record(z.string(), z.unknown()).parse(await readAdminResult(detail));
    expect(data).not.toHaveProperty("customAttributes");
    expect(data).not.toHaveProperty("customAttributeDefinitions");
    const definitions = await requestAdminQuery(hr, "admin.customAttribute.list", { entityType });
    expect(definitions.status).toBe(403);
    const denied = await updateResource(hr, entityType, code, {
      [nameKey]: "Forbidden",
      customAttributes: { grade: null },
    });
    expect(denied.status).toBe(403);
  }

  const deniedRpc = await requestAdminMutation(hr, "admin.organization.update", {
    orgCode: "ORG",
    data: { customAttributes: { grade: { invalid: true } } },
  });
  expect(deniedRpc.status).toBe(403);
  const child = { orgCode: "CHILD", orgName: "Child", orgType: OrganizationType.Department, parentCode: "ORG" };
  expect(
    (
      await requestAdminMutation(hr, "admin.organization.create", {
        ...child,
        customAttributes: { grade: "forbidden" },
      })
    ).status,
  ).toBe(403);
  expect((await requestAdminMutation(hr, "admin.organization.create", child)).status).toBe(200);
  expect((await updateResource(hr, "organization", "ORG", { orgName: "Allowed" })).status).toBe(200);
  const org = await requestAdminQuery(full, "admin.organization.detail", { orgCode: "ORG" });
  expect(await readAdminResult(org)).toMatchObject({
    orgName: "Allowed",
    customAttributes: { grade: "private-grade" },
  });
});

test.each(entries)(
  "rolls back $entityType profile, attribute, audit and outbox on final persistence failure",
  async (entry) => {
    const app = createTestApp();
    const { entityType, code, nameKey } = entry;
    await defineGrade(app, entityType);
    const created = await requestAdminMutation(app, `admin.${entityType}.create`, {
      ...entry.create,
      customAttributes: { grade: "original" },
    });
    expect(created.status).toBe(200);
    const before = await committedChanges();
    await getHarness()
      .sql`ALTER TABLE user_document_outbox ADD CONSTRAINT fail_test_outbox_write CHECK (false) NOT VALID`;
    try {
      const failed = await updateResource(app, entityType, code, {
        [nameKey]: "Rolled back",
        customAttributes: { grade: "rolled-back" },
      });
      expect(failed.status).toBe(500);
    } finally {
      await getHarness().sql`ALTER TABLE user_document_outbox DROP CONSTRAINT fail_test_outbox_write`;
    }
    expect(await committedChanges()).toEqual(before);
    const detail = await readResource(app, entityType, code);
    expect(await readAdminResult(detail)).toMatchObject({
      [nameKey]: entry.initialName,
      customAttributes: { grade: "original" },
    });
  },
);
