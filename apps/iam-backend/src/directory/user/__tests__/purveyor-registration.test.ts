import { expect, mock, test } from "bun:test";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { createUnitOfWork, type SourcePorts, type SqlSession } from "@backend/platform/unit-of-work";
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
  existingBeforeLock = false,
  existingAfterLock = false,
  organizationFound = true,
  positions = { P001: 3 },
  overrides,
}: {
  existingBeforeLock?: boolean;
  existingAfterLock?: boolean;
  organizationFound?: boolean;
  positions?: Record<string, number>;
  overrides?: Partial<Parameters<typeof createRegisterPurveyorContactUseCase>[0]>;
} = {}) {
  const audit: AuditLogInput[] = [];
  const observability: unknown[] = [];
  const deps: Parameters<typeof createRegisterPurveyorContactUseCase>[0] = {
    readDefaultPositionCode: async () => "P001",
    uuid: () => "22222222-2222-4222-8222-222222222222",
    invalidateSubjectAccess: async () => {},
    getActiveUserByMobile: async () => (existingBeforeLock ? { id: 7 } : null),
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
  const setEmployment = mock(async () => {});
  const useCase = createRegisterPurveyorContactUseCase(deps, () => ({
    lockPurveyorContactMobile: async () => {},
    getUserByMobile: async () => (existingAfterLock ? { id: 7 } : null),
    setUser: async () => ({ id: 9 }),
    getOrganizationByCode: async () => (organizationFound ? { id: 2 } : null),
    getPositionByCode: async (code) => {
      const id = positions[code];
      return id === undefined ? null : { id };
    },
    getEmploymentByUserOrgPosId: async () => null,
    setEmployment,
  }));
  return { execute: useCase.execute, audit, observability, setEmployment };
}

test.each([false, true])("rejects a missing supplier organization when the contact exists: %s", async (existing) => {
  const { execute, audit } = fixture({
    existingBeforeLock: existing,
    existingAfterLock: existing,
    organizationFound: false,
  });

  const failure = await captureRejection(execute(input, options));
  expect(failure).toBeInstanceOf(OrganizationNotFoundError);
  expect(audit).toEqual([]);
});

test("registers a new contact when the original mobile match disappears before the lock", async () => {
  const { execute, audit, observability } = fixture({ existingBeforeLock: true });

  expect(await execute(input, options)).toBe(true);
  expect(observability).toEqual([options.requestContext, options.requestContext]);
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
  const { execute, setEmployment } = fixture({
    existingBeforeLock: existing,
    existingAfterLock: existing,
    overrides: { readDefaultPositionCode: async () => "PARTNER" },
    positions: { P001: 3, PARTNER: 4 },
  });

  expect(await execute(input, options)).toBe(true);
  expect(setEmployment).toHaveBeenCalledWith(userId, 4, 2);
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
