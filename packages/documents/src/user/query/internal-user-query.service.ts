import { UserNotFoundError } from "@iam/domain/user";
import { projectPublishedUserDocument } from "../document-query";
import { parsePublishedUserDocumentRow } from "../publication/user-document-columns";
import {
  InternalUserDocumentDetailIntegrityError,
  InternalUserDocumentSearchUnavailableError,
} from "./internal-user-query.error";
import type { InternalUserDocumentQueryRepositoryPort } from "./internal-user-query.port";
export interface InternalUserDocumentQueryServiceDeps {
  readonly documentRepository: InternalUserDocumentQueryRepositoryPort;
}
export function createInternalUserDocumentQueryService(deps: InternalUserDocumentQueryServiceDeps) {
  return {
    async getDetailByUsername(username: string, authenticatedClientCode: string) {
      let row: Awaited<ReturnType<InternalUserDocumentQueryRepositoryPort["getCurrentByUsername"]>>;
      try {
        row = await deps.documentRepository.getCurrentByUsername(username);
      } catch {
        throw new InternalUserDocumentSearchUnavailableError();
      }
      if (row === null) throw new UserNotFoundError("当前用户目录不可见");
      try {
        const document = projectPublishedUserDocument(parsePublishedUserDocumentRow(row), authenticatedClientCode);
        if (document === null) throw new UserNotFoundError("当前用户目录不可见");
        return document;
      } catch (error) {
        if (error instanceof UserNotFoundError) throw error;
        throw new InternalUserDocumentDetailIntegrityError();
      }
    },
  };
}
export type InternalUserDocumentQueryService = ReturnType<typeof createInternalUserDocumentQueryService>;
