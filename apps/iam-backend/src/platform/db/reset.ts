import { sql } from "drizzle-orm";
import { type MaintenanceDatabaseOptions, withMaintenanceDatabase } from "./maintenance";
import { defaultResponsibilityTypes, defaultSystemConfigSections } from "./reset-presets";
import { organizationResponsibilityTypes, systemConfigSections } from "./schema/public";

export async function truncateApplicationData(options: MaintenanceDatabaseOptions) {
  const { signal } = options;
  return withMaintenanceDatabase("seed-reset", options, (db) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`set local search_path to public`);
      const tables = await tx.execute<{ name: string; quoted: string }>(
        sql`select tablename as name, format('%I.%I', schemaname, tablename) as quoted
            from pg_catalog.pg_tables where schemaname = 'public' order by tablename`,
      );
      if (!tables.length) throw new Error("No public tables to reset");
      signal?.throwIfAborted();
      const list = tables.map(({ quoted }) => quoted).join(", ");
      await tx.execute(sql`truncate table ${sql.raw(list)} restart identity cascade`);
      signal?.throwIfAborted();
      const types = await tx
        .insert(organizationResponsibilityTypes)
        .values(defaultResponsibilityTypes)
        .returning({ code: organizationResponsibilityTypes.code });
      const sections = await tx
        .insert(systemConfigSections)
        .values(defaultSystemConfigSections)
        .returning({ key: systemConfigSections.sectionKey });
      signal?.throwIfAborted();
      if (
        types.length !== defaultResponsibilityTypes.length ||
        sections.length !== defaultSystemConfigSections.length
      ) {
        throw new Error("Incomplete migration defaults after reset");
      }
      return {
        truncatedTables: tables.map(({ name }) => name),
        restoredResponsibilityTypes: types.map(({ code }) => code),
        restoredSystemConfigSections: sections.map(({ key }) => key),
      };
    }),
  );
}
