import { randomUUID } from "node:crypto";
import { createSubjectAccessAuthorityRepository } from "@backend/documents/core/user/subject-access/subject-access-authority.repository";
import { createSubjectFactsRedisPublisher } from "@backend/documents/core/user/subject-facts";
import { createSubjectAccessBarrier } from "@backend/identity/subject-access";
import {
  createSubjectAccessRepair,
  createSubjectAccessTransitionRecovery,
} from "@backend/identity/subject-access/recovery";
import { createRedisSubjectAccessStore } from "@backend/identity/subject-access/redis";
import type { Database } from "@backend/platform/db";
import {
  createSubjectAccessTransitionRecoveryAuthority,
  createSubjectAccessTransitionRepository,
} from "@backend/platform/db/subject-access-transition";

export function createDocumentSubjectAccessRecovery(input: {
  db: Database;
  clock: Parameters<typeof createSubjectAccessBarrier>[0]["clock"];
  redis: Parameters<typeof createRedisSubjectAccessStore>[0]["redis"] &
    Parameters<typeof createSubjectFactsRedisPublisher>[0];
  logger: Parameters<typeof createSubjectAccessRepair>[0]["logger"] &
    Parameters<typeof createSubjectAccessTransitionRecovery>[0]["logger"];
}) {
  const { db, clock, redis, logger } = input;
  const repairBacklog = createRedisSubjectAccessStore({ redis });
  const barrier = createSubjectAccessBarrier({ clock, random: { uuid: randomUUID }, store: repairBacklog });
  const subjectFactsPublisher = createSubjectFactsRedisPublisher(redis);
  const repair = createSubjectAccessRepair({
    authority: createSubjectAccessAuthorityRepository({ db, subjectFactsPublisher }),
    backlog: repairBacklog,
    barrier,
    logger,
  });
  const transitionRecovery = createSubjectAccessTransitionRecovery({
    authority: createSubjectAccessTransitionRecoveryAuthority({
      transaction: (callback) => db.transaction((tx) => callback(tx)),
    }),
    backlog: repairBacklog,
    logger,
  });
  return {
    barrier,
    repair,
    repairBacklog,
    transitionRecovery,
    transitionReaper: createSubjectAccessTransitionRepository(db),
    subjectFactsPublisher,
  };
}
