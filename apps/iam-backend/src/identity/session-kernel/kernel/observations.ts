import { type ClientSession, SessionObservationRequiredError, type UserSession } from "./model";

declare const observationBrand: unique symbol;
export interface UserSessionObservation {
  readonly [observationBrand]: "userSession";
  readonly userSession: Readonly<UserSession>;
  readonly observedAt: number;
  readonly remainingSeconds: number;
}
export interface ClientSessionObservation extends Omit<UserSessionObservation, typeof observationBrand> {
  readonly [observationBrand]: "clientSession";
  readonly clientSession: Readonly<ClientSession>;
}
export type Observation = UserSessionObservation | ClientSessionObservation;
export const owners = new WeakMap<Observation, object>();
export function assertSessionObservation(operation: object, observation: Observation) {
  if (owners.get(observation) !== operation) throw new SessionObservationRequiredError();
}
