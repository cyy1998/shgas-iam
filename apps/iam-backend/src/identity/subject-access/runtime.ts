import { createSessionKernel, type SessionKernel, type SessionKernelOptions } from "@backend/identity/session-kernel";
import { createSubjectAccessSessionRevocation } from "./adapters/session-kernel.adapter";
import {
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
  type SubjectAccessReadPort,
} from "./operation";
import { createSubjectAccessStore } from "./store";

type KernelOptions = SessionKernelOptions<SubjectAccessOperation>;
type StoreOptions = Parameters<typeof createSubjectAccessStore>[0];

export function createSubjectAccessSessionStack({
  db,
  redis,
  logger,
  sessionKernel,
}: Pick<StoreOptions, "db" | "logger"> & {
  redis: StoreOptions["redis"] & KernelOptions["redis"];
  sessionKernel: Omit<KernelOptions, "redis" | "assertOperationActive">;
}) {
  const store = createSubjectAccessStore({ db, redis, logger });
  const kernel = createSessionKernel<SubjectAccessOperation>({
    ...sessionKernel,
    redis,
    assertOperationActive: requireSubjectAccessOperation,
  });
  return { store, kernel, ...createSubjectAccessRuntime(kernel, store) };
}

export function createSubjectAccessRuntime(
  kernel: SessionKernel<SubjectAccessOperation>,
  store: SubjectAccessReadPort,
) {
  const operations = createSubjectAccessOperations({ store });
  return { operations, revocation: createSubjectAccessSessionRevocation(kernel, operations) };
}
