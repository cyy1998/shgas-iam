import { DomainBusinessError, DomainHttpStatus } from "@backend/directory/domain";
import { DirectoryErrorCode } from "@iam/contracts-directory";

export class RoleNotFoundError extends DomainBusinessError {
  constructor(message: string = "角色不存在") {
    super(message, {
      code: DirectoryErrorCode.RoleNotFound,
      httpStatus: DomainHttpStatus.NotFound,
    });
  }
}

export class RoleCodeExistsError extends DomainBusinessError {
  constructor(message: string = "角色编码已存在") {
    super(message, {
      code: DirectoryErrorCode.RoleCodeExists,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class RoleHasAssignmentError extends DomainBusinessError {
  constructor(message: string = "角色仍存在分配，无法删除") {
    super(message, {
      code: DirectoryErrorCode.RoleHasAssignment,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class RoleAssignmentExistsError extends DomainBusinessError {
  constructor(message: string = "角色分配已存在") {
    super(message, {
      code: DirectoryErrorCode.RoleAssignmentExists,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class InvalidRoleAssignmentScopeError extends DomainBusinessError {
  constructor(message: string = "角色分配作用范围非法") {
    super(message, {
      code: DirectoryErrorCode.InvalidRoleAssignmentScope,
      httpStatus: DomainHttpStatus.BadRequest,
    });
  }
}

export class RoleAssignmentTargetNotFoundError extends DomainBusinessError {
  constructor(message: string = "角色分配目标不存在或不可用") {
    super(message, {
      code: DirectoryErrorCode.RoleAssignmentTargetNotFound,
      httpStatus: DomainHttpStatus.NotFound,
    });
  }
}
