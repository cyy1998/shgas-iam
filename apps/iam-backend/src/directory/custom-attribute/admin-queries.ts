import { CustomAttributeDefinitionSchema, type CustomAttributeEntityType } from "@iam/contracts-core/custom-attributes";
import type { CustomAttributeRepository } from "./internal/postgres";

export function createCustomAttributeDefinitionQueries(repository: CustomAttributeRepository) {
  return {
    async list(entityType: CustomAttributeEntityType) {
      const rows = await repository.list(entityType);
      return rows.map((row) => CustomAttributeDefinitionSchema.parse(row));
    },
  };
}

export type CustomAttributeDefinitionQueries = ReturnType<typeof createCustomAttributeDefinitionQueries>;

export { type CustomAttributeRepository, createCustomAttributeRepository } from "./internal/postgres";
