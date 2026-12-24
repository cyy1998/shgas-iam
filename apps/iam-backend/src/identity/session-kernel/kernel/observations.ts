import type { ClientSession, UserSession } from "./model";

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

declare const verified: unique symbol;
export interface VerifiedSubject {
  readonly [verified]: true;
  readonly subjectIdentifier: string;
  readonly userId: number;
  readonly accessVersion: number;
}

export type AuthenticatedRoot = UserSessionObservation & { readonly subject: VerifiedSubject };
export type AuthenticatedClient = ClientSessionObservation & { readonly subject: VerifiedSubject };
