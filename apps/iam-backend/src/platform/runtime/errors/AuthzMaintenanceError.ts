import { CommonErrorCode } from "@iam/contracts-core";
import { SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import { AuthzError } from "./AuthzError";

export class AuthzMaintenanceError extends AuthzError {
  constructor(message: string = "系统维护中") {
    super(message, CommonErrorCode.Maintenance, SERVICE_UNAVAILABLE);
    this.name = "AuthzMaintenanceError";
  }
}
