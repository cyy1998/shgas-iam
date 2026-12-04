import { DirectoryErrorCode } from "@iam/contracts-directory";
import { DomainBusinessError, DomainHttpStatus } from "../errors";

export class OrganizationNotFoundError extends DomainBusinessError {
  constructor(message: string = "组织不存在") {
    super(message, {
      code: DirectoryErrorCode.OrganizationNotFound,
      httpStatus: DomainHttpStatus.NotFound,
    });
  }
}

export class OrganizationAlreadyExistsError extends DomainBusinessError {
  constructor(message: string = "待创建组织已存在") {
    super(message, {
      code: DirectoryErrorCode.OrganizationAlreadyExists,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationCodeExistsError extends DomainBusinessError {
  constructor(message: string = "组织编码已存在") {
    super(message, {
      code: DirectoryErrorCode.OrganizationCodeExists,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationHasChildrenError extends DomainBusinessError {
  constructor(message: string = "该组织下存在子组织，无法删除") {
    super(message, {
      code: DirectoryErrorCode.OrganizationHasChildren,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationHasEmploymentError extends DomainBusinessError {
  constructor(message: string = "该组织层级内存在开放任职，无法停用或删除") {
    super(message, {
      code: DirectoryErrorCode.OrganizationHasEmployment,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationHasOpenResponsibilityAssignmentError extends DomainBusinessError {
  constructor(message: string = "该组织层级内存在开放责任任命，无法暂停、停用或删除") {
    super(message, {
      code: DirectoryErrorCode.OrganizationHasOpenResponsibilityAssignment,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationHasOpenDelegationError extends DomainBusinessError {
  constructor() {
    super("该对象存在未结束的委托，无法删除；请先结束相关委托", {
      code: DirectoryErrorCode.OrganizationHasOpenDelegation,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}
