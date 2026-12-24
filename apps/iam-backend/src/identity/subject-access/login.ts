import { z } from "zod";
import { SubjectAccessDisabledError } from "./errors";

const subjectId = z.uuid();

export type LoginIdentity = Readonly<{ userId: number; subjectIdentifier: string; accessVersion: number }>;

export type SubjectAccessRecord =
  | { kind: "absent" }
  | { kind: "present"; userId: number; enabled: boolean; accessVersion: number };

export interface SubjectAccessReadPort {
  read(subjectIdentifier: string): Promise<SubjectAccessRecord>;
}

export function createLoginCheck(store: SubjectAccessReadPort) {
  return async (subjectIdentifier: string): Promise<LoginIdentity> => {
    if (!subjectId.safeParse(subjectIdentifier).success) throw new SubjectAccessDisabledError("identity_mismatch");
    const account = await store.read(subjectIdentifier);
    if (account.kind !== "present" || !account.enabled) throw new SubjectAccessDisabledError();
    return { userId: account.userId, subjectIdentifier, accessVersion: account.accessVersion };
  };
}
