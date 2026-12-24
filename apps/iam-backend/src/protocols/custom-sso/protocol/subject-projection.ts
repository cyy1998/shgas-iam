import type { SessionScope, VerifiedSubject } from "@backend/identity/session-kernel/core";
import { createSubjectProjection } from "@backend/identity/subject-access/core";
import type { SubjectClaimName } from "@iam/contracts-core";
import { resolveCustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";
import {
  parseSubjectClaimSelection,
  SUBJECT_CLAIM_CATALOG,
  type SubjectFactsSnapshot,
} from "@iam/contracts-core/subject-projection";

export interface SubjectFactsReader {
  read(subjectIdentifier: string): Promise<SubjectFactsSnapshot | null>;
}

export function projectCustomSsoSubject(
  sessions: Pick<SessionScope, "subjectIdentifier">,
  subjectFacts: SubjectFactsReader,
  subject: VerifiedSubject,
  clientCode: string,
  claims: readonly SubjectClaimName[],
) {
  const projection = createSubjectProjection(sessions, subjectFacts);
  return resolveCustomSsoSubjectProjection(
    { resolve: (input) => projection.resolve(input, subject) },
    {
      subjectIdentifier: subject.subjectIdentifier,
      clientCode,
      selection: parseSubjectClaimSelection({ catalogVersion: SUBJECT_CLAIM_CATALOG.version, claims }),
    },
  );
}
