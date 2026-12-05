import { type CustomAttributeDefinitionCommandDeps, createCustomAttributeDefinitionCommands } from "./admin-commands";
import { type CustomAttributeRepository, createCustomAttributeDefinitionQueries } from "./admin-queries";

export { type CustomAttributeDefinitionCommands, createCustomAttributeDefinitionCommands } from "./admin-commands";
export {
  type CustomAttributeDefinitionQueries,
  createCustomAttributeDefinitionQueries,
  createCustomAttributeRepository,
} from "./admin-queries";
export {
  DefinitionCreateInputSchema,
  DefinitionListInputSchema,
  DefinitionSetEnabledInputSchema,
  DefinitionUpdateInputSchema,
} from "./admin-schema";

export function createCustomAttributeAdmin(
  source: CustomAttributeDefinitionCommandDeps,
  repository: CustomAttributeRepository,
) {
  return { ...createCustomAttributeDefinitionQueries(repository), ...createCustomAttributeDefinitionCommands(source) };
}
