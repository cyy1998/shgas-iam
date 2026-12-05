import { createOrganizationCommands, type OrganizationCommandDeps } from "./admin-commands";
import { createOrganizationQueries } from "./admin-queries";

export { bindOrganizationParticipants, createOrganizationCommands, type OrganizationCommands } from "./admin-commands";
export { createOrganizationQueries, createOrganizationRepository, type OrganizationQueries } from "./admin-queries";
export {
  OrganizationChildrenQueryDtoSchema,
  OrganizationCreateDtoSchema,
  OrganizationPaginationQueryDtoSchema,
  OrganizationSelectorQueryDtoSchema,
  OrganizationUpdateDtoSchema,
} from "./admin-schema";

export function createOrganizationAdmin({
  organizationRepository,
  customAttributeDefinitions,
  responsibilityReader,
  ...source
}: OrganizationCommandDeps & Parameters<typeof createOrganizationQueries>[0]) {
  return {
    ...createOrganizationQueries({ organizationRepository, customAttributeDefinitions, responsibilityReader }),
    ...createOrganizationCommands({ ...source, organizationRepository }),
  };
}
