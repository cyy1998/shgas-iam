import type { SqlSession } from "@backend/platform/db";
import { findOrganizationIdByCode } from "./internal/records";

export {
  findEnabledOrganizationByCode,
  loadOrganizationAncestorPaths,
  lockEnabledOrganization,
} from "./internal/records";

export async function hasEnabledOrganizationByCode(db: Pick<SqlSession, "select">, orgCode: string) {
  return (await findOrganizationIdByCode(db, orgCode, { enabledOnly: true })) !== null;
}
