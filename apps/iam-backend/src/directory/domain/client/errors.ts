import { CommonErrorCode } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { DomainBusinessError, DomainHttpStatus } from "../errors";

export class ClientNotFoundError extends DomainBusinessError {
  constructor(message: string = "客户端不存在") {
    super(message, {
      code: DirectoryErrorCode.ClientNotFound,
      httpStatus: DomainHttpStatus.NotFound,
    });
  }
}

export class ClientCodeExistsError extends DomainBusinessError {
  constructor(message: string = "客户端编码已存在") {
    super(message, {
      code: DirectoryErrorCode.ClientCodeExists,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class ClientHasRoleError extends DomainBusinessError {
  constructor(message: string = "应用仍存在未删除的角色，请先处理角色分配并删除角色后再删除应用") {
    super(message, {
      code: DirectoryErrorCode.ClientHasRole,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class ClientCodeImmutableError extends DomainBusinessError {
  constructor(message: string = "客户端编码创建后不可修改") {
    super(message, {
      code: CommonErrorCode.BadRequest,
      httpStatus: DomainHttpStatus.BadRequest,
    });
  }
}

export class ClientHasOpenDelegationError extends DomainBusinessError {
  constructor() {
    super("该对象存在未结束的委托，无法删除；请先结束相关委托", {
      code: DirectoryErrorCode.ClientHasOpenDelegation,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}
