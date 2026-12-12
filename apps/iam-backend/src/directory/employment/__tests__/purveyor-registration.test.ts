import { expect, mock, test } from "bun:test";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import type { SourcePorts, SqlSession } from "@backend/platform/db";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import { captureRejection } from "@iam/test-support/assertions";
import { createRegisterPurveyorContactUseCase, type RegisterPurveyorContactOptions } from "../purveyor-registration";

const input = { username: "contact", mobile: "13800000000", name: "Contact", orgCode: "SUP" };
const options: RegisterPurveyorContactOptions = {
  actor: {
    actorType: "client",
    actorClientCode: "portal",
    actorUserId: null,
    actorUsername: null,
    actorSystemKey: null,
  },
  requestContext: {
    sourceApp: "iam",
    requestId: "req-1",
    traceId: "trace-1",
    ip: null,
    userAgent: null,
    route: "/internal/users/purveyor/contacts",
    method: "POST",
  },
};
function fixture({
  existingContact = false,
  organizationFound = true,
  positions = { P001: 3 },
  overrides,
}: {
  existingContact?: boolean;
  organizationFound?: boolean;
  positions?: Record<string, number>;
  overrides?: Partial<Parameters<typeof createRegisterPurveyorContactUseCase>[0]>;
} = {}) {
  const audit: AuditLogInput[] = [];
  const observability: unknown[] = [];
  const deps: Parameters<typeof createRegisterPurveyorContactUseCase>[0] = {
    readDefaultPositionCode: async () => "P001",
    uuid: mock(() => "22222222-2222-4222-8222-222222222222"),
    invalidateSubjectAccess: async () => {},
    async recordAuditLog(event) {
      audit.push(event);
    },
    recordUserDocumentChanges: async () => {},
    uow: createUnitOfWork<SqlSession, SourcePorts>({
      db: { transaction: async (work) => await work({} as SqlSession) },
      logger: { warn() {} },
      createTxPorts(db, lifecycle) {
        observability.push(lifecycle.observability);
        return { db, observability: lifecycle.observability };
      },
    }),
    ...overrides,
  };
  let lockedMobile: string | undefined;
  const setEmployment = mock(async () => {});
  const useCase = createRegisterPurveyorContactUseCase(deps, () => ({
    async lockPurveyorContactMobile(mobile) {
      lockedMobile = mobile;
    },
    async getUserByMobile(mobile) {
      expect(lockedMobile).toBe(mobile);
      return existingContact ? { id: 7 } : null;
    },
    setUser: async () => ({ id: 9 }),
    getPlacement: async (_orgCode, positionCode) => ({
      organizationId: organizationFound ? 2 : null,
      positionId: positions[positionCode] ?? null,
    }),
    getEmploymentByUserOrgPosId: async () => null,
    setEmployment,
  }));
  return { execute: useCase.execute, audit, observability, setEmployment, uuid: deps.uuid };
}

test.each([false, true])(
  "reports a missing supplier before a missing position, existing contact: %s",
  async (existing) => {
    const { execute, audit } = fixture({
      existingContact: existing,
      organizationFound: false,
      positions: {},
    });

    const failure = await captureRejection(execute(input, options));
    expect(failure).toBeInstanceOf(OrganizationNotFoundError);
    expect(audit).toEqual([]);
  },
);

test("registers a new contact when the locked mobile has no match", async () => {
  const { execute, audit, observability } = fixture();

  expect(await execute(input, options)).toBe(true);
  expect(observability).toEqual([options.requestContext]);
  expect(audit).toMatchObject([
    {
      targetId: 9,
      requestId: "req-1",
      traceId: "trace-1",
      details: { existingContact: false, mobile: "138****0000" },
    },
  ]);
});

test.each([
  [false, 9],
  [true, 7],
])("registers the configured position when the contact already exists: %s", async (existing, userId) => {
  const { execute, setEmployment, uuid } = fixture({
    existingContact: existing,
    overrides: { readDefaultPositionCode: async () => "PARTNER" },
    positions: { P001: 3, PARTNER: 4 },
  });

  expect(await execute(input, options)).toBe(true);
  expect(setEmployment).toHaveBeenCalledWith(userId, 4, 2);
  expect(uuid).toHaveBeenCalledTimes(existing ? 0 : 1);
});

test("propagates audit failure before sending a production welcome SMS", async () => {
  const unavailable = new Error("audit unavailable");
  const { execute } = fixture({
    overrides: {
      async recordAuditLog() {
        throw unavailable;
      },
      async sendWelcomeSms() {
        throw new Error("unexpected SMS");
      },
    },
  });

  const failure = await captureRejection(execute(input, options));
  expect(failure).toBe(unavailable);
});
