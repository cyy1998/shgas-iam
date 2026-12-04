import { OrganizationNotFoundError, toOrganizationDto } from "@backend/directory/domain/organization";
import type { readEnabledOrganizationByCode } from "./internal/records";

export { readEnabledOrganizationByCode } from "./internal/records";

export function createInternalOrganizationQueries(
  readByCode: (orgCode: string) => ReturnType<typeof readEnabledOrganizationByCode>,
) {
  async function findOrganizationByCode(orgCode: string) {
    const organization = await readByCode(orgCode);
    return organization === null ? null : toOrganizationDto(organization);
  }

  async function getOrganizationByCode(orgCode: string) {
    const organization = await findOrganizationByCode(orgCode);
    if (organization === null) throw new OrganizationNotFoundError("组织不存在");
    return organization;
  }

  return { findOrganizationByCode, getOrganizationByCode };
}

export type InternalOrganizationQueries = ReturnType<typeof createInternalOrganizationQueries>;
