import type { SessionKernel } from "@iam/session-kernel";
import {
  createSubjectAccessOperations,
  type SubjectAccessOperation,
  type SubjectAccessOperationBarrierPort,
} from "@iam/subject-access";
import { createSubjectAccessSessionRevocation } from "@iam/subject-access/session-kernel";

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
