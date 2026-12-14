export type GatewayErrorCode =
  | "GATEWAY_INPUT_INVALID"
  | "GATEWAY_SCOPE_ENV_MISMATCH"
  | "GATEWAY_INPUT_TOO_LARGE"
  | "GATEWAY_VARIABLES_INVALID"
  | "GATEWAY_VALIDATION_FAILED"
  | "GATEWAY_UNAUTHORIZED"
  | "GATEWAY_AUTH_UNAVAILABLE"
  | "GATEWAY_REMOTE_INVALID"
  | "GATEWAY_REMOTE_UNAVAILABLE"
  | "GATEWAY_OWNERSHIP_CONFLICT"
  | "GATEWAY_SNAPSHOT_INVALID"
  | "GATEWAY_APPLY_ROLLED_BACK"
  | "GATEWAY_APPLY_UNKNOWN"
  | "GATEWAY_ROLLBACK_FAILED"
  | "GATEWAY_BUSY"
  | "GATEWAY_BLOCKED"
  | "GATEWAY_STOPPING";

export class GatewayError extends Error {
  constructor(
    readonly code: GatewayErrorCode,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}
