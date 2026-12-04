import { SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import type { DirectoryReadFailure } from "../../query/directory-search";

export class InternalUserDocumentSearchUnavailableError extends Error {
  readonly code = DirectoryErrorCode.UserSearchUnavailable;
  readonly httpStatus = SERVICE_UNAVAILABLE;

  constructor(readonly diagnostic: DirectoryReadFailure) {
    super("用户搜索暂时不可用");
    this.name = new.target.name;
  }
}

export class InternalUserDocumentDetailIntegrityError extends Error {
  readonly code = DirectoryErrorCode.UserSearchUnavailable;
  readonly httpStatus = SERVICE_UNAVAILABLE;

  constructor(readonly diagnostic: DirectoryReadFailure) {
    super("已发布的 User Document Detail 不符合严格契约");
    this.name = new.target.name;
  }
}
