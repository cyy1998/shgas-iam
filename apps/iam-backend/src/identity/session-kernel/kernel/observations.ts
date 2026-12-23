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

interface ObservationMetadata {
  operation: object;
  factory: symbol;
  sidSeed: Buffer | null;
}

const observations = new WeakMap<Observation, ObservationMetadata>();

function metadataFor(operation: object, observation: Observation) {
  const metadata = observations.get(observation);
  if (!metadata || metadata.operation !== operation) throw new SessionObservationRequiredError();
  return metadata;
}

export function assertSessionObservation(operation: object, observation: Observation): void {
  metadataFor(operation, observation);
}

export function createObservationRegistry() {
  const factory = Symbol();
  return {
    register(operation: object, observation: Observation, sidSeed: Buffer | null) {
      observations.set(observation, { operation, factory, sidSeed });
    },
    require(operation: object, observation: Observation) {
      const metadata = metadataFor(operation, observation);
      if (metadata.factory !== factory) throw new SessionObservationRequiredError();
      return metadata;
    },
  };
}
