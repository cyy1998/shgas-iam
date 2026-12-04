import { CustomError } from "@backend/platform/runtime/errors";
import type {
  ClientDelegationResolutionIntegrityViolation,
  ClientDelegationResolutionMissingInputs,
} from "@backend/surfaces/integration/services/delegation/client-delegation-resolution.type";
import { SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import { DirectoryErrorCode } from "@iam/contracts-directory";

export const CLIENT_DELEGATION_RESOLUTION_INPUT_NOT_FOUND_MESSAGE = "委托解析输入无法识别";
export const CLIENT_DELEGATION_RESOLUTION_UNAVAILABLE_MESSAGE = "委托解析暂时不可用";

export type ClientDelegationResolutionFailureDiagnostic =
  | {
      failureCategory: "integrity-violation";
      violations: ClientDelegationResolutionIntegrityViolation[];
    }
  | {
      failureCategory: "persistence-failure" | "statement-timeout" | "handler-timeout";
      context: {
        orgCode: string;
        clientId: number;
        usernameCount: number;
      };
    };

export class ClientDelegationResolutionUnavailableError extends CustomError {
  constructor(
    readonly diagnostic: ClientDelegationResolutionFailureDiagnostic,
    cause?: unknown,
  ) {
    super(CLIENT_DELEGATION_RESOLUTION_UNAVAILABLE_MESSAGE, {
      code: DirectoryErrorCode.ClientDelegationResolutionUnavailable,
      httpStatus: SERVICE_UNAVAILABLE,
    });
    this.name = new.target.name;
    if (cause !== undefined) this.cause = cause;
  }
}

export class ClientDelegationResolutionInputNotFoundError extends Error {
  readonly code = DirectoryErrorCode.ClientDelegationResolutionInputNotFound;

  constructor(readonly missingInputs: ClientDelegationResolutionMissingInputs) {
    super(CLIENT_DELEGATION_RESOLUTION_INPUT_NOT_FOUND_MESSAGE);
    this.name = new.target.name;
  }
}
