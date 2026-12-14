import { adminAuditTransactionOptions } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import { findPositionByCode } from "@backend/directory/position/internal-queries";
import type { SourceTx, SqlSession } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import { firstRow } from "@backend/platform/db/query-utils";
import { systemConfigSections } from "@backend/platform/db/schema/public";
import { eq } from "@backend/platform/db/sql";
import {
  type AdminAuditContext,
  buildAdminResourceAudit,
  createAdminAuditWriter,
} from "@backend/platform/runtime/audit";
import { AuditActions, SYSTEM_CONFIG_DEFAULTS, type SystemConfigSectionKey } from "@iam/contracts-directory";
import { createSystemConfigAdminCore } from "./internal/admin-core";

interface SystemConfigAdminOptions extends Pick<AdminSourceCommandDeps, "uow"> {
  db: Pick<SqlSession, "select">;
  invalidateSection: (sectionKey: SystemConfigSectionKey) => Promise<void>;
  clock?: AdminSourceCommandDeps["clock"];
}

async function lockSection({ db }: SourceTx, sectionKey: SystemConfigSectionKey) {
  const condition = eq(systemConfigSections.sectionKey, sectionKey);
  const current = firstRow(await db.select().from(systemConfigSections).where(condition).for("update"));
  if (current !== null) return current;

  await db
    .insert(systemConfigSections)
    .values({ sectionKey, value: SYSTEM_CONFIG_DEFAULTS[sectionKey] })
    .onConflictDoNothing({ target: systemConfigSections.sectionKey });

  const seeded = firstRow(await db.select().from(systemConfigSections).where(condition).for("update"));
  if (seeded === null) throw new Error("System config section was not found after seeding");
  return seeded;
}

export function createSystemConfigAdmin({
  db,
  uow,
  invalidateSection,
  clock = { nowDate: () => new Date() },
}: SystemConfigAdminOptions) {
  return createSystemConfigAdminCore<AdminAuditContext>({
    list: async () => db.select().from(systemConfigSections),
    transaction(context, run) {
      return uow.transaction(
        (tx) =>
          run({
            lock: (key) => lockSection(tx, key),
            hasEnabledPosition: async (code) => (await findPositionByCode(tx.db, code, { enabledOnly: true })) !== null,
            async update(id, value, version) {
              const [updated] = await tx.db
                .update(systemConfigSections)
                .set({ value, version, updateTime: clock.nowDate() })
                .where(eq(systemConfigSections.id, id))
                .returning();
              if (!updated) throw new Error("Locked system config section was not updated");
              return updated;
            },
            async recordChange(id, details) {
              const { sectionKey } = details;
              const audit = createAdminAuditWriter(createAuditRepository(tx.db));
              await audit.recordAuditLog(
                buildAdminResourceAudit(
                  AuditActions["system_config.update"],
                  { type: "system_config", id, code: sectionKey },
                  details,
                  context,
                ),
              );
              tx.afterCommit.bestEffort("system_config.cache.invalidate", () => invalidateSection(sectionKey));
            },
          }),
        adminAuditTransactionOptions(context),
      );
    },
  });
}
