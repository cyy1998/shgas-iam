import { mock } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import { testSsoPeppers } from "@backend/platform/db/testing/seed";
import { UserType } from "@iam/contracts-core";
import type { Json } from "drizzle-orm";
import { z } from "zod";
import { createClientAdmin } from "../admin-commands";
import type { ClientAdmissionFilter } from "../internal/admin-types";
import { createClientRepositoryFixture } from "./client-sso-fixture";

export const filter = { field: "userType", op: "eq", value: UserType.Formal } as const;

const filterSchema = z.object({ field: z.literal("userType"), op: z.literal("eq"), value: z.enum(UserType) });

export function validateFixtureFilter(input: unknown) {
  return filterSchema.safeParse(input).data;
}

export function createClientAdmissionTestFixture<Filter extends ClientAdmissionFilter>(
  currentFilter: Json = null,
  validateFilter: (input: unknown) => Filter | undefined,
) {
  const record = {
    id: 1,
    clientCode: "expense",
    clientName: "Expense",
    clientSecret: "internal-only",
    enabled: false,
    filter: currentFilter,
  };
  const getAdmission = mock(async () => ({ enabled: record.enabled, filter: record.filter }));
  const lockClientAdmission = mock(async () => record);
  const updateAdmission = mock(async () => true);
  const recordAuditLog = mock(async () => {});
  const evaluate = mock(async () => {
    throw new Error("Published facts unavailable");
  });
  const invalidateClient = mock(async () => {});
  const invalidateRuntimeSnapshot = mock(async () => {});
  const clientRepository = {
    ...createClientRepositoryFixture(),
    getAdmission,
    lockClientAdmission,
    updateAdmission,
    findSubjectIdentifier: async () => "fixture-subject",
  };
  const { admission: service } = createClientAdmin(
    {
      clientSsoSecretPeppers: testSsoPeppers,
      clientRepository,
      admission: { evaluate, validateFilter, adminClientCodes: ["iam-admin"] },
      clientCache: { invalidateRuntimeSnapshot, invalidateClient, invalidateUpdatedClient: unexpectedTestCall },
      uow: createSourceCommandTestUnitOfWork(),
    },
    () => ({ clientRepository, auditService: { recordAuditLog } }),
  );
  return {
    service,
    getAdmission,
    lockClientAdmission,
    updateAdmission,
    recordAuditLog,
    evaluate,
    invalidateClient,
    invalidateRuntimeSnapshot,
  };
}
