import { createOrganizationResponsibilityResolver } from "@backend/directory/assignment-resolution/organization-responsibility";
import { createRoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import type { DbClient } from "@backend/platform/db";
import type { DocumentBuildResult } from "../build/document-builder.service";
import { createUserDocumentBuilder } from "../build/user-document-builder";
import type { PublishedUserDocument } from "../document";
import { PublishedUserDocumentSchema, USER_DOCUMENT_SCHEMA_VERSION } from "../document";
import { createUserDocumentRowRepository } from "../publication/user-document-row.repository";
export interface UserDocumentProjectionBundle<TDocument extends PublishedUserDocument> {
  readonly schemaVersion: number;
  readonly parseDocumentRow: (input: unknown) => TDocument;
  readonly createBuilder: (input: {
    db: DbClient;
    clock: { nowDate: () => Date };
    batchSize: number;
    signal?: AbortSignal;
  }) => {
    buildOne: (target: { userId: number; sourceVersion: string }) => Promise<TDocument | null>;
    buildMany: (targets: Array<{ userId: number; sourceVersion: string }>) => Promise<TDocument[]>;
    buildManyResults: (
      targets: Array<{ userId: number; sourceVersion: string }>,
    ) => Promise<DocumentBuildResult<TDocument>[]>;
  };
  readonly createRowRepository: typeof createUserDocumentRowRepository;
}

export function createUserDocumentProjectionBundle<TDocument extends PublishedUserDocument>(input: {
  schemaVersion: number;
  parseDocumentRow: (row: unknown) => TDocument;
  createBuilder: UserDocumentProjectionBundle<TDocument>["createBuilder"];
}): UserDocumentProjectionBundle<TDocument> {
  return {
    schemaVersion: input.schemaVersion,
    parseDocumentRow: input.parseDocumentRow,
    createBuilder: input.createBuilder,
    createRowRepository: createUserDocumentRowRepository,
  };
}

export function createCurrentUserDocumentProjectionBundle() {
  return createUserDocumentProjectionBundle<PublishedUserDocument>({
    schemaVersion: USER_DOCUMENT_SCHEMA_VERSION,
    parseDocumentRow: (value) => PublishedUserDocumentSchema.parse(value),
    createBuilder(input) {
      return createUserDocumentBuilder({
        db: input.db,
        roleAssignmentResolver: createRoleAssignmentResolver(input.db),
        responsibilityResolver: createOrganizationResponsibilityResolver(input.db),
        clock: input.clock,
        config: { batchSize: input.batchSize },
        signal: input.signal,
      });
    },
  });
}
