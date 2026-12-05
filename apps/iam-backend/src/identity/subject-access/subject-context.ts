import { z } from "zod";
import { SubjectAccessDisabledError } from "./errors";

const SubjectAccessContextSchema = z.strictObject({
  version: z.literal(1),
  subjectIdentifier: z.uuid(),
  accessVersion: z.number().int().positive(),
});

export type SubjectAccessContext = z.infer<typeof SubjectAccessContextSchema>;

export function parseSubjectAccessContext(serialized: unknown): SubjectAccessContext {
  if (typeof serialized !== "string") throw new SubjectAccessDisabledError();
  try {
    return SubjectAccessContextSchema.parse(JSON.parse(serialized));
  } catch {
    throw new SubjectAccessDisabledError();
  }
}

export function encodeSubjectAccessContext(context: SubjectAccessContext): string {
  return JSON.stringify(context);
}
