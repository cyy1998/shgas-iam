import type { SessionKernel } from "@backend/identity/session-kernel";
import { createSubjectAccessSessionRevocation } from "./adapters/session-kernel.adapter";
import { createSubjectAccessOperations, type SubjectAccessOperation } from "./operation";
import type { SubjectAccessReadPort } from "./operation.port";

export { createIamRootSessionService, resolveOptionalPermittedRootSession } from "./root-session";
export { createSubjectAccessSessionRevocation };

export function createSubjectAccessRuntime(
  kernel: SessionKernel<SubjectAccessOperation>,
  store: SubjectAccessReadPort,
) {
  const operations = createSubjectAccessOperations({ store });
  return { operations, revocation: createSubjectAccessSessionRevocation(kernel, operations) };
}
