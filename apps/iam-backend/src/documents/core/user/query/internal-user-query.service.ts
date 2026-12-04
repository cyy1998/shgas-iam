import { UserNotFoundError } from "@backend/directory/domain/user";
import { ClientCodeSchema, type UserDocument, UserDocumentSchema } from "@iam/contracts-core";
import { userDocumentSelection } from "@iam/contracts-directory";
import { DirectoryIntegrityError, describeDirectoryReadFailure } from "../../query/directory-search";
import { clientRoleBucketKey } from "../document";
import { parseUserDocumentColumns } from "../publication/user-document-columns";
import {
  InternalUserDocumentDetailIntegrityError,
  InternalUserDocumentSearchUnavailableError,
} from "./internal-user-query.error";
import type { InternalUserDocumentQueryRepositoryPort } from "./internal-user-query.port";
import { prepareUserDocumentProjection } from "./user-document-search.projection";

const fullProjection = prepareUserDocumentProjection(
  userDocumentSelection.compileSelection(Object.keys(UserDocumentSchema.shape)),
);

export interface InternalUserDocumentQueryServiceDeps {
  readonly documentRepository: InternalUserDocumentQueryRepositoryPort;
}
export function createInternalUserDocumentQueryService(deps: InternalUserDocumentQueryServiceDeps) {
  return {
    async getDetailByUsername(username: string, authenticatedClientCode: string, startQuery?: () => void) {
      let row: Awaited<ReturnType<InternalUserDocumentQueryRepositoryPort["getCurrentByUsername"]>>;
      try {
        row = await deps.documentRepository.getCurrentByUsername(username, startQuery);
      } catch (error) {
        throw new InternalUserDocumentSearchUnavailableError(describeDirectoryReadFailure(error, "query"));
      }
      if (row === null) throw new UserNotFoundError("当前用户目录不可见");
      try {
        const { row: validated } = parseUserDocumentColumns(row);
        if (!validated.searchVisible) throw new DirectoryIntegrityError("searchVisible", validated.userId);
        const key = clientRoleBucketKey(ClientCodeSchema.parse(authenticatedClientCode));
        const { global, clients } = validated.employmentRoles;
        const exists = Object.hasOwn(clients, key);
        // The full selection includes every public field and the row was strictly validated.
        return fullProjection({
          ...validated,
          attributesPresent: validated.customAttributes !== null,
          globalRoles: global,
          clientRoleSlots: exists ? clients[key] : null,
          clientRoleBucketExists: exists,
          clientRoleBucketType: exists ? "array" : null,
        }) as UserDocument;
      } catch (error) {
        const integrity =
          error instanceof DirectoryIntegrityError ? error : new DirectoryIntegrityError("document", row.userId, error);
        throw new InternalUserDocumentDetailIntegrityError(describeDirectoryReadFailure(integrity, "integrity"));
      }
    },
  };
}
export type InternalUserDocumentQueryService = ReturnType<typeof createInternalUserDocumentQueryService>;
