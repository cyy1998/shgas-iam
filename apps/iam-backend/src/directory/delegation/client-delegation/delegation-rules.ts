import { DomainBusinessError, DomainHttpStatus } from "@backend/directory/domain";
import { CommonErrorCode } from "@iam/contracts-core";

export function validateClientDelegationCandidate(candidate: {
  delegatorUserId: number;
  delegateeUserId: number;
  startTime: Date;
  endTime: Date;
}) {
  if (candidate.delegatorUserId === candidate.delegateeUserId) {
    throw new DomainBusinessError("不允许自委托", {
      code: CommonErrorCode.BadRequest,
      httpStatus: DomainHttpStatus.BadRequest,
    });
  }
  if (!(candidate.startTime.getTime() < candidate.endTime.getTime())) {
    throw new DomainBusinessError("委托开始时间必须早于结束时间", {
      code: CommonErrorCode.BadRequest,
      httpStatus: DomainHttpStatus.BadRequest,
    });
  }
}
