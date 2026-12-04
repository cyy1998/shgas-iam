import type {
  SubjectAccessBeginReceipt,
  SubjectAccessMutationReceipt,
  SubjectAccessTransitionTarget,
} from "@iam/contracts-core/subject-access";
import { z } from "zod";

export type { SubjectAccessBeginReceipt, SubjectAccessMutationReceipt, SubjectAccessTransitionTarget };

export const SUBJECT_ACCESS_RECORD_VERSION = 1;

export const SubjectAccessStateSchema = z.enum(["enabled", "blocking", "disabled"]);
export type SubjectAccessState = z.infer<typeof SubjectAccessStateSchema>;

export const SubjectAccessRecordSchema = z
  .object({
    version: z.literal(SUBJECT_ACCESS_RECORD_VERSION),
    subjectIdentifier: z.uuid(),
    state: SubjectAccessStateSchema,
    transitionId: z.uuid().optional(),
    updatedAt: z.iso.datetime(),
  })
  .strict()
  .superRefine((record, context) => {
    if (record.state === "blocking" && record.transitionId === undefined) {
      context.addIssue({
        code: "custom",
        path: ["transitionId"],
        message: "blocking Subject Access record requires a transition ID",
      });
    }
  });

export type SubjectAccessRecord = z.infer<typeof SubjectAccessRecordSchema>;

export interface SubjectAccessTransition {
  readonly subjectIdentifier: string;
  readonly transitionId: string;
  readonly previousCommittedTransitionId: string | null;
}

export function serializeSubjectAccessRecord(record: SubjectAccessRecord) {
  return JSON.stringify(SubjectAccessRecordSchema.parse(record));
}

export function parseSubjectAccessRecord(serialized: string) {
  try {
    return SubjectAccessRecordSchema.safeParse(JSON.parse(serialized) as unknown);
  } catch {
    return {
      success: false as const,
      error: new z.ZodError([
        {
          code: "custom",
          path: [],
          message: "invalid Subject Access record JSON",
        },
      ]),
    };
  }
}
