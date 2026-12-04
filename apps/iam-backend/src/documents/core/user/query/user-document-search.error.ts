import { CommonErrorCode } from "@iam/contracts-core";
import { SERVICE_UNAVAILABLE, UNPROCESSABLE_ENTITY } from "@iam/contracts-core/http";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import type { DirectoryReadFailure } from "../../query/directory-search";

export class UserDocumentFilterValidationError extends Error {
  readonly code = CommonErrorCode.ValidationFailed;
  readonly httpStatus = UNPROCESSABLE_ENTITY;

  constructor() {
    super("User Document Filter 不符合严格契约或资源预算");
    this.name = new.target.name;
  }
}

export class UserDocumentSearchResultTooLargeError extends Error {
  readonly code = DirectoryErrorCode.UserSearchResultTooLarge;
  readonly httpStatus = UNPROCESSABLE_ENTITY;

  constructor() {
    super("用户搜索结果超过固定上限");
    this.name = new.target.name;
  }
}

export class UserDocumentSearchUnavailableError extends Error {
  readonly code = DirectoryErrorCode.UserSearchUnavailable;
  readonly httpStatus = SERVICE_UNAVAILABLE;

  constructor(readonly diagnostic: DirectoryReadFailure) {
    super("用户搜索暂时不可用");
    this.name = new.target.name;
  }
}
