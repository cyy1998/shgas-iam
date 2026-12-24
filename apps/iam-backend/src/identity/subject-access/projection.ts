import {
  createPermittedClientSubjectProjectionService,
  type SubjectFactsSnapshot,
} from "@iam/contracts-core/subject-projection";
import type { SessionScope, VerifiedSubject } from "../session-kernel/core";
import { SubjectAccessDisabledError } from "./errors";

export function createSubjectProjection(
  sessions: Pick<SessionScope, "subjectIdentifier">,
  subjectFacts: { read(subjectIdentifier: string): Promise<SubjectFactsSnapshot | null> },
) {
  return createPermittedClientSubjectProjectionService<VerifiedSubject>({
    subjectFacts,
    assertPermission(subject, identifier) {
      if (sessions.subjectIdentifier(subject) !== identifier) throw new SubjectAccessDisabledError("identity_mismatch");
    },
  });
}
