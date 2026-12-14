import { DomainBusinessError, DomainHttpStatus } from "@backend/directory/domain/errors";
import { BadRequestError } from "@backend/platform/runtime/errors";
import {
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

interface StoredSection {
  id: number;
  sectionKey: SystemConfigSectionKey;
  value: Record<string, unknown>;
  version: number;
  updateTime: Date;
}

type SectionAudit = {
  sectionKey: SystemConfigSectionKey;
  previousVersion: number;
  version: number;
  changes: Record<string, { from: unknown; to: unknown }>;
};

interface SectionTransaction {
  lock(sectionKey: SystemConfigSectionKey): Promise<StoredSection>;
  hasEnabledPosition(code: string): Promise<boolean>;
  update(id: number, value: UpdateSystemConfigSectionInput["value"], version: number): Promise<StoredSection>;
  recordChange(id: number, audit: SectionAudit): Promise<void>;
}

interface SectionStore<Context> {
  list(): Promise<readonly StoredSection[]>;
  transaction<T>(context: Context, run: (tx: SectionTransaction) => Promise<T>): Promise<T>;
}

function hydrateSection(sectionKey: SystemConfigSectionKey, row?: StoredSection) {
  const defaultValue = SYSTEM_CONFIG_DEFAULTS[sectionKey];
  const parsed = row && SystemConfigValueSchemaBySection[sectionKey].safeParse(row.value);
  const record = SystemConfigSectionRecordSchema.parse({
    sectionKey,
    defaultValue,
    value: parsed?.success ? parsed.data : defaultValue,
    version: row?.version ?? 1,
    updateTime: row?.updateTime.toISOString() ?? null,
  });
  return { record, valid: parsed?.success ?? true };
}

function configAuditValue(field: string, value: unknown) {
  if (field !== "portalUrl" || typeof value !== "string") return value;
  // Portal URLs can contain credentials or sensitive query parameters.
  const url = URL.parse(value);
  if (url === null) return "[invalid-url]";
  return url.username || url.password || url.search || url.hash ? `${url.origin}${url.pathname}` : value;
}

export function createSystemConfigAdminCore<Context>(store: SectionStore<Context>) {
  return {
    async listSections() {
      const rows = await store.list();
      const rowsBySection = new Map(rows.map((row) => [row.sectionKey, row]));
      return SYSTEM_CONFIG_SECTION_KEYS.map(
        (sectionKey) => hydrateSection(sectionKey, rowsBySection.get(sectionKey)).record,
      );
    },

    async updateSection(
      rawInput: UpdateSystemConfigSectionInput,
      context: Context,
    ): Promise<UpdateSystemConfigSectionResult> {
      const input = UpdateSystemConfigSectionInputSchema.parse(rawInput);
      const { sectionKey, expectedVersion, value } = input;

      return store.transaction(context, async (tx) => {
        const row = await tx.lock(sectionKey);
        if (row.version !== expectedVersion) {
          throw new DomainBusinessError("系统配置已更新，请重新加载后重试", {
            code: DirectoryErrorCode.SystemConfigVersionConflict,
            httpStatus: DomainHttpStatus.Conflict,
          });
        }

        if (
          input.sectionKey === "purveyor_registration" &&
          !(await tx.hasEnabledPosition(input.value.defaultPositionCode))
        ) {
          throw new BadRequestError("供应商注册的默认岗位必须存在且已启用");
        }

        const { valid, record } = hydrateSection(sectionKey, row);
        const previous: Record<string, unknown> = valid ? record.value : row.value;
        const changes: SectionAudit["changes"] = {};
        for (const [field, to] of Object.entries(value)) {
          const from = previous[field];
          if (!valid || from !== to) {
            changes[field] = { from: configAuditValue(field, from), to: configAuditValue(field, to) };
          }
        }
        if (valid && Object.keys(changes).length === 0) return { changed: false, result: record };

        const updated = await tx.update(row.id, value, row.version + 1);
        await tx.recordChange(row.id, { sectionKey, previousVersion: row.version, version: updated.version, changes });
        return { changed: true, result: hydrateSection(sectionKey, updated).record };
      });
    },
  };
}
