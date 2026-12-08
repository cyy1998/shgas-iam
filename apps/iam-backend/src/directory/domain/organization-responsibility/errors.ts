import { DirectoryErrorCode } from "@iam/contracts-directory";
import { DomainBusinessError, DomainHttpStatus } from "../errors";

export class OrganizationResponsibilityAssignmentNotFoundError extends DomainBusinessError {
  constructor(message: string = "组织责任任命不存在") {
    super(message, {
      code: DirectoryErrorCode.OrganizationResponsibilityAssignmentNotFound,
      httpStatus: DomainHttpStatus.NotFound,
    });
  }
}

export class OrganizationResponsibilityAssignmentNotOpenError extends DomainBusinessError {
  constructor(message: string = "组织责任任命已结束") {
    super(message, {
      code: DirectoryErrorCode.OrganizationResponsibilityAssignmentNotOpen,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationResponsibilityHolderEmploymentUnavailableError extends DomainBusinessError {
  constructor(message: string = "责任持有任职未启用或不存在") {
    super(message, {
      code: DirectoryErrorCode.OrganizationResponsibilityHolderEmploymentUnavailable,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationResponsibilityTargetOrganizationUnavailableError extends DomainBusinessError {
  constructor(message: string = "责任目标组织未启用或不存在") {
    super(message, {
      code: DirectoryErrorCode.OrganizationResponsibilityTargetOrganizationUnavailable,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationResponsibilityAssignmentDuplicateOpenError extends DomainBusinessError {
  constructor(message: string = "同一任职已持有该 Open 组织责任") {
    super(message, {
      code: DirectoryErrorCode.OrganizationResponsibilityAssignmentDuplicateOpen,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationResponsibilityAssignmentCardinalityConflictError extends DomainBusinessError {
  constructor(message: string = "目标组织的 Open 责任已达到基数上限") {
    super(message, {
      code: DirectoryErrorCode.OrganizationResponsibilityAssignmentCardinalityConflict,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationResponsibilityAssignmentUnmanageableConflictError extends DomainBusinessError {
  constructor(message: string = "责任槽位已占用；如果当前列表没有可管理记录，请联系完整管理员") {
    super(message, {
      code: DirectoryErrorCode.OrganizationResponsibilityAssignmentUnmanageableConflict,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationResponsibilityTypeNotFoundError extends DomainBusinessError {
  constructor() {
    super("组织责任类型不存在", {
      code: DirectoryErrorCode.OrganizationResponsibilityTypeNotFound,
      httpStatus: DomainHttpStatus.NotFound,
    });
  }
}

export class OrganizationResponsibilityTypeCodeDuplicateError extends DomainBusinessError {
  constructor() {
    super("组织责任类型编码已存在", {
      code: DirectoryErrorCode.OrganizationResponsibilityTypeCodeDuplicate,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationResponsibilityTypeUnavailableError extends DomainBusinessError {
  constructor() {
    super("组织责任类型未启用或不存在", {
      code: DirectoryErrorCode.OrganizationResponsibilityTypeUnavailable,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationResponsibilityTypeHasOpenAssignmentsError extends DomainBusinessError {
  constructor() {
    super("组织责任类型存在开放任命", {
      code: DirectoryErrorCode.OrganizationResponsibilityTypeHasOpenAssignments,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class OrganizationResponsibilityTypeCardinalityConflictError extends DomainBusinessError {
  constructor() {
    super("同一目标组织存在多条开放任命，无法改为单一名额", {
      code: DirectoryErrorCode.OrganizationResponsibilityTypeCardinalityConflict,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}
