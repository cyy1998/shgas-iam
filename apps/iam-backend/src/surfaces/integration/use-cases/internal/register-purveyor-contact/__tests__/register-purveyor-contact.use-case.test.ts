import { expect, test } from "bun:test";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import type { SubjectAccessMutationReceipt } from "@backend/identity/subject-access";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import { captureRejection } from "@iam/test-support/assertions";
import type { RegisterPurveyorContactTransactionPorts } from "../register-purveyor-contact.port";
import {
  createRegisterPurveyorContactUseCase,
  type RegisterPurveyorContactOptions,
} from "../register-purveyor-contact.use-case";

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
const receipt: SubjectAccessMutationReceipt = {
  subjectIdentifier: "22222222-2222-4222-8222-222222222222",
  transitionId: "20000000-0000-4000-8000-000000000002",
  ownerToken: "20000000-0000-4000-8000-000000000003",
};

function fixture({
  existingBeforeLock = false,
  existingAfterLock = false,
  organizationFound = true,
  overrides,
}: {
  existingBeforeLock?: boolean;
  existingAfterLock?: boolean;
  organizationFound?: boolean;
  overrides?: Partial<Parameters<typeof createRegisterPurveyorContactUseCase>[0]>;
} = {}) {
  const audit: AuditLogInput[] = [];
  const observability: unknown[] = [];
  const transactionPorts: RegisterPurveyorContactTransactionPorts = {
    userRepository: {
      lockPurveyorContactMobile: async () => {},
      getUserByMobile: async () => (existingAfterLock ? { id: 7 } : null),
      setUser: async () => ({ id: 9 }),
    },
    organizationRepository: {
      getOrganizationByCode: async () => (organizationFound ? { id: 2 } : null),
    },
    positionRepository: { getPositionByCode: async () => ({ id: 3 }) },
    employmentRepository: {
      getEmploymentByUserOrgPosId: async () => null,
      setEmployment: async () => {},
    },
    userDocumentInvalidation: { recordChanges: async () => {} },
    subjectAccessMutation: { runMutation: async (_receipt, mutate) => await mutate() },
  };
  const useCase = createRegisterPurveyorContactUseCase({
    config: { nodeEnv: "test" },
    random: { uuid: () => receipt.subjectIdentifier },
    userReader: { getActiveUserByMobile: async () => (existingBeforeLock ? { id: 7 } : null) },
    auditLogWriter: {
      async recordAuditLog(event) {
        audit.push(event);
      },
    },
    mobileService: {
      getPurveyorWelcomeMessage: () => "welcome",
      async sendMessage() {
        throw new Error("unexpected SMS");
      },
    },
    subjectAccessLifecycle: { run: async ({ mutate }) => await mutate(receipt) },
    uow: createUnitOfWork<RegisterPurveyorContactTransactionPorts, RegisterPurveyorContactTransactionPorts>({
      db: { transaction: async (work) => await work(transactionPorts) },
      logger: { error() {}, warn() {} },
      createTxPorts(tx, lifecycle) {
        observability.push(lifecycle.observability);
        return tx;
      },
    }),
    ...overrides,
  });
  return { execute: useCase.execute, audit, observability };
}

test("aborts registration before any source write when Subject Access cannot pre-block", async () => {
  const unavailable = new Error("subject access unavailable");
  const { execute, audit, observability } = fixture({
    overrides: {
      subjectAccessLifecycle: {
        async run() {
          throw unavailable;
        },
      },
    },
  });

  const failure = await captureRejection(execute(input, options));
  expect(failure).toBe(unavailable);
  expect(observability).toEqual([]);
  expect(audit).toEqual([]);
});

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

test("propagates audit failure before sending a production welcome SMS", async () => {
  const unavailable = new Error("audit unavailable");
  const { execute } = fixture({
    overrides: {
      config: { nodeEnv: "production" },
      auditLogWriter: {
        async recordAuditLog() {
          throw unavailable;
        },
      },
    },
  });

  const failure = await captureRejection(execute(input, options));
  expect(failure).toBe(unavailable);
});
