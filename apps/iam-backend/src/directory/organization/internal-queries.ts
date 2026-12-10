import type { SqlSession } from "@backend/platform/unit-of-work";
import { findOrganizationIdByCode } from "./internal/records";

export async function hasEnabledOrganizationByCode(db: Pick<SqlSession, "select">, orgCode: string) {
  return (await findOrganizationIdByCode(db, orgCode, { enabledOnly: true })) !== null;
}
