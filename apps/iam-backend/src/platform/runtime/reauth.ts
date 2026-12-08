export interface ReauthFrom {
  userSessionId: string;
  instance: string;
  authTime: number;
}

export interface ReauthSessionObservation {
  observedAt: number;
  userSession: ReauthFrom;
}

export function isAuthenticationTooOld(maxAge: number, { observedAt, userSession }: ReauthSessionObservation) {
  return observedAt - userSession.authTime > maxAge * 1000;
}

export function isReauthSatisfied(reauthFrom: ReauthFrom, { userSession }: ReauthSessionObservation) {
  return (
    userSession.userSessionId !== reauthFrom.userSessionId ||
    userSession.instance !== reauthFrom.instance ||
    userSession.authTime > reauthFrom.authTime
  );
}

export function needsContinuationReauthentication(
  maxAge: number | undefined,
  reauthFrom: ReauthFrom | undefined,
  observation: ReauthSessionObservation,
) {
  return (
    (reauthFrom !== undefined && !isReauthSatisfied(reauthFrom, observation)) ||
    (maxAge !== undefined && maxAge > 0 && isAuthenticationTooOld(maxAge, observation))
  );
}
