import { isDeepStrictEqual } from "node:util";
import { OrganizationResponsibilityIntegrityError } from "@backend/directory/assignment-resolution/organization-responsibility";
import { ZodError } from "zod";
import { UserDocumentSourceIntegrityError } from "../build/document-build.error";
import type { DocumentBuildResult } from "../build/document-builder.service";
import { assertUserDocumentInventoryPage, requirePositiveSafeInteger } from "./user-document-inventory.guards";

export interface UserDocumentReadinessProjection {
  userId: number;
  subjectIdentifier: string;
  sourceVersion: string;
  publishedAt: Date;
}

export interface UserDocumentReadinessPageRow<
  TDocument extends UserDocumentReadinessProjection = UserDocumentReadinessProjection,
> {
  userId: number;
  subjectIdentifier: string;
  currentDocument: TDocument | null;
  documentIssue: string | null;
  publicationMatches?: (expected: TDocument) => boolean;
}

export interface UserDocumentVerificationSummary {
  userCount: number;
  documentCount: number;
  documentSubjectCount: number;
  distinctDocumentSubjectCount: number;
  orphanDocumentCount: number;
  missingConstraints: string[];
  deletedUsers: number;
  tombstones: number;
  placeholders: number;
}

export interface UserDocumentReadinessInventoryPort<
  TDocument extends UserDocumentReadinessProjection = UserDocumentReadinessProjection,
> {
  readVerificationSummary: (signal?: AbortSignal) => Promise<UserDocumentVerificationSummary>;
  scanPage: (input: {
    afterUserId: number;
    limit: number;
    signal?: AbortSignal;
  }) => Promise<Array<UserDocumentReadinessPageRow<TDocument>>>;
}

export interface UserDocumentGateFailure {
  code: string;
  count: number;
  samples: string[];
}

export function createUserDocumentPostgresGate<TDocument extends UserDocumentReadinessProjection>(deps: {
  schemaVersion: number;
  repository: UserDocumentReadinessInventoryPort<TDocument> & {
    rebuildExpected: (
      profiles: TDocument[],
      observedAt: Date,
      signal?: AbortSignal,
    ) => Promise<DocumentBuildResult<TDocument>[]>;
  };
  clock: { nowDate: () => Date };
}) {
  return {
    async verify(input: { batchSize: number; signal?: AbortSignal }) {
      const observedAt = deps.clock.nowDate();
      return await runUserDocumentInventoryGate({
        version: deps.schemaVersion,
        observedAt,
        batchSize: input.batchSize,
        signal: input.signal,
        inventory: deps.repository,
        async checkPage(page, failures) {
          for (const row of page) {
            if (row.currentDocument === null) failures.add(row.documentIssue ?? "document-invalid", row.userId);
          }
          const currentRows = page.filter(
            (row): row is UserDocumentReadinessPageRow<TDocument> & { currentDocument: TDocument } =>
              row.currentDocument !== null,
          );
          const currentDocuments = currentRows.map(({ currentDocument }) => currentDocument);
          input.signal?.throwIfAborted();
          const results = await deps.repository.rebuildExpected(currentDocuments, observedAt, input.signal);
          input.signal?.throwIfAborted();
          if (
            results.length !== currentDocuments.length ||
            results.some(
              (result, index) =>
                result.userId !== currentDocuments[index]!.userId ||
                result.sourceVersion !== currentDocuments[index]!.sourceVersion,
            )
          ) {
            throw new Error("User Document PostgreSQL gate authoritative rebuild was incomplete");
          }
          results.forEach((result, index) => {
            const profile = currentDocuments[index]!;
            if (result.status === "failed") {
              if (
                !(result.error instanceof UserDocumentSourceIntegrityError) &&
                !(result.error instanceof OrganizationResponsibilityIntegrityError) &&
                !(result.error instanceof ZodError)
              )
                throw result.error;
              failures.add("document-source-invalid", result.userId);
              return;
            }
            if (
              result.document.userId !== profile.userId ||
              result.document.subjectIdentifier !== profile.subjectIdentifier ||
              result.document.sourceVersion !== profile.sourceVersion
            )
              throw new Error("User Document PostgreSQL gate authoritative rebuild identity was inconsistent");
            const matches = currentRows[index]!.publicationMatches;
            if (
              !(matches
                ? matches(result.document)
                : isDeepStrictEqual(withoutRebuiltAt(profile), withoutRebuiltAt(result.document)))
            ) {
              failures.add("document-authoritative-mismatch", profile.userId);
            }
          });
        },
      });
    },
  };
}

async function runUserDocumentInventoryGate<TDocument extends UserDocumentReadinessProjection>(input: {
  version: number;
  batchSize: number;
  signal?: AbortSignal;
  observedAt: Date;
  inventory: UserDocumentReadinessInventoryPort<TDocument>;
  checkPage: (
    page: Array<UserDocumentReadinessPageRow<TDocument>>,
    failures: ReturnType<typeof createUserDocumentGateFailureCollector>,
  ) => Promise<void>;
}) {
  requirePositiveSafeInteger(input.batchSize, "batchSize");
  input.signal?.throwIfAborted();
  const summary = await input.inventory.readVerificationSummary(input.signal);
  input.signal?.throwIfAborted();
  const failures = createUserDocumentGateFailureCollector();
  collectUserDocumentSummaryFailures(summary, failures.add);
  if (summary.missingConstraints.length) failures.missingConstraints(summary.missingConstraints);
  let afterUserId = 0;
  let verifiedUsers = 0;
  while (true) {
    input.signal?.throwIfAborted();
    const page = await input.inventory.scanPage({
      afterUserId,
      limit: input.batchSize,
      signal: input.signal,
    });
    input.signal?.throwIfAborted();
    if (page.length === 0) break;
    assertUserDocumentInventoryPage(page, afterUserId, input.batchSize);
    verifiedUsers += page.length;
    await input.checkPage(page, failures);
    input.signal?.throwIfAborted();
    afterUserId = page.at(-1)!.userId;
    if (page.length < input.batchSize) break;
  }
  input.signal?.throwIfAborted();
  if (verifiedUsers !== summary.userCount) {
    failures.add("verified-user-count-mismatch", undefined, Math.abs(summary.userCount - verifiedUsers));
  }
  const report = failures.report();
  return {
    version: input.version,
    gate: "postgres" as const,
    verifiedAt: input.observedAt.toISOString(),
    status: report.length === 0 ? ("passed" as const) : ("failed" as const),
    counts: {
      users: summary.userCount,
      documents: summary.documentCount,
      verifiedUsers,
      deletedUsers: summary.deletedUsers,
      tombstones: summary.tombstones,
      placeholders: summary.placeholders,
    },
    failures: report,
  };
}

function createUserDocumentGateFailureCollector() {
  const failures = new Map<string, { count: number; samples: string[] }>();
  return {
    missingConstraints(names: string[]) {
      failures.set("document-constraint-missing", { count: names.length, samples: names });
    },
    add(code: string, userId?: number, count = 1) {
      const failure = failures.get(code) ?? { count: 0, samples: [] };
      failure.count += count;
      const sample = userId === undefined ? undefined : `user:${userId}`;
      if (sample !== undefined && failure.samples.length < 10 && !failure.samples.includes(sample)) {
        failure.samples.push(sample);
      }
      failures.set(code, failure);
    },
    report(): UserDocumentGateFailure[] {
      return [...failures].map(([code, failure]) => ({ code, ...failure }));
    },
  };
}

function collectUserDocumentSummaryFailures(
  summary: UserDocumentVerificationSummary,
  add: (code: string, userId?: number, count?: number) => void,
) {
  if (summary.documentCount !== summary.userCount) {
    add("document-count-mismatch", undefined, Math.abs(summary.userCount - summary.documentCount));
  }
  const expectedSubjects = summary.userCount - summary.placeholders;
  if (summary.documentSubjectCount !== expectedSubjects) {
    add("document-subject-count-mismatch", undefined, Math.abs(expectedSubjects - summary.documentSubjectCount));
  }
  if (summary.distinctDocumentSubjectCount !== expectedSubjects) {
    add("document-subject-not-unique", undefined, Math.abs(expectedSubjects - summary.distinctDocumentSubjectCount));
  }
  if (summary.orphanDocumentCount > 0) add("orphan-document", undefined, summary.orphanDocumentCount);
}

function withoutRebuiltAt<TDocument extends UserDocumentReadinessProjection>(profile: TDocument) {
  const { publishedAt: _publishedAt, ...comparable } = profile;
  return comparable;
}
