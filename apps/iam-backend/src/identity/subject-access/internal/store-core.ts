import { z } from "zod";
import { SubjectAccessUnavailableError } from "../errors";

const CachedSubjectAccessRecordSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("absent") }),
  z.strictObject({
    kind: z.literal("present"),
    subjectIdentifier: z.uuid(),
    enabled: z.boolean(),
    accessVersion: z.number().int().positive(),
  }),
]);

export type SubjectAccessRecord = { kind: "absent" } | { kind: "present"; enabled: boolean; accessVersion: number };

interface SubjectAccessCoreOptions {
  sourceReader(subjectIdentifier: string): Promise<SubjectAccessRecord>;
  cache: {
    read(subjectIdentifier: string): Promise<string | null>;
    write(subjectIdentifier: string, serialized: string): Promise<void>;
    invalidate(subjectIdentifier: string): Promise<void>;
  };
  logger?: { warn(fields: { subjectIdentifier: string }, message: string): void };
}

export function createSubjectAccessStoreCore({ sourceReader, cache, logger }: SubjectAccessCoreOptions) {
  async function invalidate(subjectIdentifier: string) {
    try {
      await cache.invalidate(subjectIdentifier);
    } catch {
      try {
        logger?.warn({ subjectIdentifier }, "Subject Access cache invalidation failed");
      } catch {
        // Cache expiry remains the fallback if invalidation or logging fails.
      }
    }
  }

  async function read(subjectIdentifier: string): Promise<SubjectAccessRecord> {
    let cached: string | null = null;
    try {
      cached = await cache.read(subjectIdentifier);
    } catch {
      // Read directly from the source when the cache is unavailable.
    }
    if (cached !== null) {
      try {
        const parsed = CachedSubjectAccessRecordSchema.parse(JSON.parse(cached));
        if (parsed.kind === "absent") return { kind: "absent" };
        if (parsed.subjectIdentifier === subjectIdentifier) {
          return { kind: "present", enabled: parsed.enabled, accessVersion: parsed.accessVersion };
        }
        await invalidate(subjectIdentifier);
      } catch {
        await invalidate(subjectIdentifier);
      }
    }

    let record: SubjectAccessRecord;
    try {
      record = await sourceReader(subjectIdentifier);
    } catch (cause) {
      throw new SubjectAccessUnavailableError(cause);
    }

    const envelope =
      record.kind === "present"
        ? { kind: record.kind, subjectIdentifier, enabled: record.enabled, accessVersion: record.accessVersion }
        : record;
    try {
      await cache.write(subjectIdentifier, JSON.stringify(envelope));
    } catch {
      // A failed backfill does not invalidate the source result.
    }
    return record;
  }

  return { read, invalidate };
}

export type SubjectAccessStore = ReturnType<typeof createSubjectAccessStoreCore>;
