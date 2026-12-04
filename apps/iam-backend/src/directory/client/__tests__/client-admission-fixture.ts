import { mock } from "bun:test";
import { createSourceCommandTestUnitOfWork } from "@backend/directory/admin/__tests__/source-command-fixture";
import { UserType } from "@iam/contracts-core";
import type { Json } from "drizzle-orm";
import { z } from "zod";
import { createClientAdmissionService } from "../admission-admin";

export const filter = { field: "userType", op: "eq", value: UserType.Formal } as const;

const filterSchema = z.object({ field: z.literal("userType"), op: z.literal("eq"), value: z.enum(UserType) });

export function validateFixtureFilter(input: unknown) {
  return filterSchema.safeParse(input).data;
}

export function createClientAdmissionTestFixture<Filter extends NonNullable<Json>>(
  currentFilter: Json = null,
  validateFilter: (input: unknown) => Filter | undefined,
) {
  const record = { id: 1, clientCode: "expense", clientName: "Expense", enabled: false, filter: currentFilter };
  const get = mock(async () => record);
  const save = mock(async () => true);
  const setEnabled = mock(async () => true);
  const recordAuditLog = mock(async () => {});
  const evaluate = mock(async () => {
    throw new Error("Published facts unavailable");
  });
  const invalidateClient = mock(async () => {});
  const client = { get, lock: get, save, setEnabled, findSubjectIdentifier: async () => "fixture-subject" };
  const service = createClientAdmissionService(
    {
      client,
      evaluate,
      validateFilter,
      adminClientCodes: ["iam-admin"],
      logger: { error() {} },
      invalidateRuntimeSnapshot: invalidateClient,
      uow: createSourceCommandTestUnitOfWork(),
    },
    () => ({ client, audit: { recordAuditLog } }),
  );
  return { service, get, save, setEnabled, recordAuditLog, evaluate, invalidateClient };
}
