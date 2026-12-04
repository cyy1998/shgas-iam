import type {
  LoginFailureResult,
  LoginRestriction,
  TemporaryLoginRestriction,
} from "@backend/identity/login-restriction/login-restriction";

export type AuthenticationLoginRestrictionStatus = Pick<
  TemporaryLoginRestriction,
  "triggerMethod" | "remainingSeconds"
>;

export type AuthenticationLoginFailureStatus = Pick<LoginFailureResult, "failureCount" | "remainingAttempts"> & {
  restriction: AuthenticationLoginRestrictionStatus | null;
};

export interface AuthenticationLoginRestriction {
  recordFailure(input: Parameters<LoginRestriction["recordFailure"]>[0]): Promise<AuthenticationLoginFailureStatus>;
  getRestriction(userId: number): Promise<AuthenticationLoginRestrictionStatus | null>;
  clearLoginState(userId: number): Promise<unknown>;
}
