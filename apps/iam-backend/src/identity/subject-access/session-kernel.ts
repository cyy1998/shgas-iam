import type { SessionKernel } from "@backend/identity/session-kernel";
import { createSubjectAccessSessionRevocation } from "./adapters/session-kernel.adapter";
import { createSubjectAccessOperations, type SubjectAccessOperation } from "./operation";
import type { SubjectAccessOperationBarrierPort } from "./operation.port";

export { createSubjectAccessSessionContext } from "./adapters/session-context";

export { createSubjectAccessSessionRevocation };

export function createSubjectAccessRuntime(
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

  return { operations, revocation };
}
