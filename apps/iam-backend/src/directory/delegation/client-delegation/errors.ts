import { DomainBusinessError, DomainHttpStatus } from "@backend/directory/domain";
import { DirectoryErrorCode } from "@iam/contracts-directory";

export class ClientDelegationNotFoundError extends DomainBusinessError {
  constructor(message: string = "委托记录不存在") {
    super(message, {
      code: DirectoryErrorCode.ClientDelegationNotFound,
      httpStatus: DomainHttpStatus.NotFound,
    });
  }
}

export class ClientDelegationEndedError extends DomainBusinessError {
  constructor(message: string = "该委托已结束，不允许再修改") {
    super(message, {
      code: DirectoryErrorCode.ClientDelegationEnded,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class ClientDelegationConflictError extends DomainBusinessError {
  constructor(message: string = "同一应用在相交的组织范围和期间内已有委托") {
    super(message, {
      code: DirectoryErrorCode.ClientDelegationConflict,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}
