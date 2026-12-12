import { adminAuditTransactionOptions } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import { DomainBusinessError, DomainHttpStatus } from "@backend/directory/domain/errors";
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
import { BadRequestError } from "@backend/platform/runtime/errors";
import {
  AuditActions,
  DirectoryErrorCode,
  SYSTEM_CONFIG_DEFAULTS,
  SYSTEM_CONFIG_SECTION_KEYS,
  type SystemConfigSectionKey,
  SystemConfigSectionRecordSchema,
  SystemConfigValueSchemaBySection,
  type UpdateSystemConfigSectionInput,
  UpdateSystemConfigSectionInputSchema,
  type UpdateSystemConfigSectionResult,
} from "@iam/contracts-directory";

interface SystemConfigAdminOptions extends Pick<AdminSourceCommandDeps, "uow"> {
  db: Pick<SqlSession, "select">;
  invalidateSection: (sectionKey: SystemConfigSectionKey) => Promise<void>;
  clock?: AdminSourceCommandDeps["clock"];
}

function readStoredSection(sectionKey: SystemConfigSectionKey, row?: typeof systemConfigSections.$inferSelect) {
  const defaultValue = SYSTEM_CONFIG_DEFAULTS[sectionKey];
  if (!row) return { valid: true, value: defaultValue };
  const parsed = SystemConfigValueSchemaBySection[sectionKey].safeParse(row.value);
  return parsed.success ? { valid: true, value: parsed.data } : { valid: false, value: defaultValue };
}

function sectionRecord(sectionKey: SystemConfigSectionKey, row?: typeof systemConfigSections.$inferSelect) {
  const defaultValue = SYSTEM_CONFIG_DEFAULTS[sectionKey];
  const stored = readStoredSection(sectionKey, row);
  return SystemConfigSectionRecordSchema.parse({
    sectionKey,
    defaultValue,
    value: stored.value,
    version: row?.version ?? 1,
    updateTime: row?.updateTime.toISOString() ?? null,
  });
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

function configAuditValue(field: string, value: unknown) {
  if (field !== "portalUrl" || typeof value !== "string") return value;
  // Portal URLs can contain credentials or sensitive query parameters.
  const url = URL.parse(value);
  if (url === null) return "[invalid-url]";
  return url.username || url.password || url.search || url.hash ? `${url.origin}${url.pathname}` : value;
}

export function createSystemConfigAdmin({
  db,
  uow,
  invalidateSection,
  clock = { nowDate: () => new Date() },
}: SystemConfigAdminOptions) {
  return {
    async listSections() {
      const rows = await db.select().from(systemConfigSections);
      const rowsBySection = new Map(rows.map((row) => [row.sectionKey, row]));
      return SYSTEM_CONFIG_SECTION_KEYS.map((sectionKey) => sectionRecord(sectionKey, rowsBySection.get(sectionKey)));
    },

    async updateSection(
      rawInput: UpdateSystemConfigSectionInput,
      context: AdminAuditContext,
    ): Promise<UpdateSystemConfigSectionResult> {
      const input = UpdateSystemConfigSectionInputSchema.parse(rawInput);
      const { sectionKey, expectedVersion, value } = input;

      return uow.transaction(async (tx) => {
        const row = await lockSection(tx, sectionKey);
        if (row.version !== expectedVersion) {
          throw new DomainBusinessError("系统配置已更新，请重新加载后重试", {
            code: DirectoryErrorCode.SystemConfigVersionConflict,
            httpStatus: DomainHttpStatus.Conflict,
          });
        }

        if (
          input.sectionKey === "purveyor_registration" &&
          (await findPositionByCode(tx.db, input.value.defaultPositionCode, { enabledOnly: true })) === null
        ) {
          throw new BadRequestError("供应商注册的默认岗位必须存在且已启用");
        }

        const stored = readStoredSection(sectionKey, row);
        const current = sectionRecord(sectionKey, row);
        const rawCurrentValue: Record<string, unknown> = stored.valid ? current.value : row.value;
        const changes: Record<string, { from: unknown; to: unknown }> = {};
        for (const [field, to] of Object.entries(value)) {
          const from = rawCurrentValue[field];
          if (!stored.valid || from !== to) {
            changes[field] = { from: configAuditValue(field, from), to: configAuditValue(field, to) };
          }
        }
        if (stored.valid && Object.keys(changes).length === 0) return { changed: false, result: current };

        const updated = firstRow(
          await tx.db
            .update(systemConfigSections)
            .set({ value, version: row.version + 1, updateTime: clock.nowDate() })
            .where(eq(systemConfigSections.id, row.id))
            .returning(),
        );
        if (updated === null) throw new Error("Locked system config section was not updated");

        const audit = createAdminAuditWriter(createAuditRepository(tx.db));
        await audit.recordAuditLog(
          buildAdminResourceAudit(
            AuditActions["system_config.update"],
            { type: "system_config", id: row.id, code: sectionKey },
            { sectionKey, previousVersion: row.version, version: updated.version, changes },
            context,
          ),
        );
        tx.afterCommit.bestEffort("system_config.cache.invalidate", () => invalidateSection(sectionKey));
        return { changed: true, result: sectionRecord(sectionKey, updated) };
      }, adminAuditTransactionOptions(context));
    },
  };
}
