import type { SubjectAccessStore } from "./store";

export type SubjectAccessReadPort = Pick<SubjectAccessStore, "read">;

interface SubjectAccessRevocationTarget {
  kind: "userSession" | "clientSession";
  id: string;
  instance: string;
  userSessionId: string;
  subjectIdentifier: string;
  clientId?: string;
}

interface SubjectAccessRevocationResult {
  target: SubjectAccessRevocationTarget;
  status: "terminated" | "already_terminated" | "missing" | "expired" | "excluded" | "replaced" | "failed" | "unknown";
}

/** Only confirmed terminations count. Unfinished targets retain their original instance identity. */
export interface SubjectAccessRevocationSummary {
  userSessionsTerminated: number;
  clientSessionsTerminated: number;
  results: SubjectAccessRevocationResult[];
  unfinished: SubjectAccessRevocationTarget[];
}
