import { IamRootClientUnauthorizedError } from "@backend/identity/subject-access/core";

export class CustomSsoClientDeliveryUnauthorizedError extends IamRootClientUnauthorizedError {
  constructor() {
    super("未登录");
    this.name = "CustomSsoClientDeliveryUnauthorizedError";
  }
}
