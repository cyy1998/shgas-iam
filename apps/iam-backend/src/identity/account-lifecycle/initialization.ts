import type { SubjectAccessBootstrap } from "@backend/identity/subject-access/redis";

export async function completeInitializationAccess(input: {
  subjectIdentifier: string;
  nowDate: () => Date;
  signal?: AbortSignal;
  verifyPostgres(): Promise<{ status: "passed" | "failed" }>;
  factsArePublished(): Promise<boolean>;
  seedMany: SubjectAccessBootstrap["seedMany"];
  verifyAccess(): Promise<{ status: "passed" | "failed" }>;
}) {
  if ((await input.verifyPostgres()).status !== "passed")
    throw new Error("initialization-postgres-publication-pending");
  input.signal?.throwIfAborted();
  if (!(await input.factsArePublished())) throw new Error("initialization-redis-facts-pending");
  input.signal?.throwIfAborted();
  const seeded = await input.seedMany(
    [{ subjectIdentifier: input.subjectIdentifier, state: "enabled" }],
    input.nowDate(),
  );
  if ((await input.verifyAccess()).status !== "passed") throw new Error("initialization-access-not-verified");
  return seeded;
}
