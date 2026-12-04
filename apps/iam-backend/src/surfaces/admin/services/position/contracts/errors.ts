import { DomainBusinessError, DomainHttpStatus } from "@backend/directory/domain";
import { DirectoryErrorCode } from "@iam/contracts-directory";

export class PositionNotFoundError extends DomainBusinessError {
  constructor(message: string = "岗位不存在") {
    super(message, {
      code: DirectoryErrorCode.PositionNotFound,
      httpStatus: DomainHttpStatus.NotFound,
    });
  }
}

export class PositionCodeExistsError extends DomainBusinessError {
  constructor(message: string = "岗位编码已存在") {
    super(message, {
      code: DirectoryErrorCode.PositionCodeExists,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class PositionHasEmploymentError extends DomainBusinessError {
  constructor(message: string = "该岗位存在开放任职，无法停用或删除") {
    super(message, {
      code: DirectoryErrorCode.PositionHasEmployment,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}
