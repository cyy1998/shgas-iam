import type { SessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessOperations,
  type SubjectAccessOperation,
  type SubjectAccessOperationBarrierPort,
} from "@backend/identity/subject-access";
import { createSubjectAccessSessionRevocation } from "@backend/identity/subject-access/session-kernel";

export function createProtocolOperations(
  kernel: SessionKernel<SubjectAccessOperation>,
  barrier: SubjectAccessOperationBarrierPort,
) {
  const revocation = createSubjectAccessSessionRevocation(kernel, {
    run: (callback) => operations.run(callback),
  });
  const operations: ReturnType<typeof createSubjectAccessOperations> = createSubjectAccessOperations({
    barrier,
    revocation,
  });
  return operations;
}
