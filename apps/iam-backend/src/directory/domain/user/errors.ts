import { CommonErrorCode } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { DomainBusinessError, DomainHttpStatus } from "../errors";

export class UserNotFoundError extends DomainBusinessError {
  constructor(message: string = "用户不存在") {
    super(message, {
      code: DirectoryErrorCode.UserNotFound,
      httpStatus: DomainHttpStatus.NotFound,
    });
  }
}

export class UsernameAlreadyExistsError extends DomainBusinessError {
  constructor(message: string = "用户名已存在") {
    super(message, {
      code: DirectoryErrorCode.UsernameAlreadyExists,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class InvalidMobileError extends DomainBusinessError {
  constructor(message: string = "无效手机号") {
    super(message, {
      code: DirectoryErrorCode.InvalidMobile,
      httpStatus: DomainHttpStatus.BadRequest,
    });
  }
}

export class MobileAlreadyExistsError extends DomainBusinessError {
  constructor(message: string = "手机号已存在") {
    super(message, {
      code: DirectoryErrorCode.MobileAlreadyExists,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class WxIdAlreadyExistsError extends DomainBusinessError {
  constructor(message: string = "企业微信身份已存在") {
    super(message, {
      code: DirectoryErrorCode.WxIdAlreadyExists,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class InvalidOldPasswordError extends DomainBusinessError {
  constructor(message: string = "旧密码错误") {
    super(message, {
      code: DirectoryErrorCode.InvalidOldPassword,
      httpStatus: DomainHttpStatus.BadRequest,
    });
  }
}

export class WeakPasswordError extends DomainBusinessError {
  constructor(message: string = "新密码强度过低") {
    super(message, {
      code: DirectoryErrorCode.WeakPassword,
      httpStatus: DomainHttpStatus.BadRequest,
    });
  }
}

export class UserPasswordUnchangedError extends DomainBusinessError {
  constructor(message: string = "旧密码与新密码相同") {
    super(message, {
      code: CommonErrorCode.BadRequest,
      httpStatus: DomainHttpStatus.BadRequest,
    });
  }
}

export class UserHasOpenEmploymentError extends DomainBusinessError {
  constructor(message: string = "该用户存在开放任职，无法删除") {
    super(message, {
      code: DirectoryErrorCode.UserHasActiveEmployment,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class UserHasOpenClientDelegationError extends DomainBusinessError {
  constructor(message: string = "该用户存在未结束的委托，无法删除；请先结束相关委托") {
    super(message, {
      code: DirectoryErrorCode.UserHasOpenClientDelegation,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}
