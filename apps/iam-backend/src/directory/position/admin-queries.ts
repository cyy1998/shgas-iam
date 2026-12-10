import type { CustomAttributeRepository } from "@backend/directory/custom-attribute/admin-queries";
import { readActiveCustomAttributes } from "@backend/directory/custom-attribute/values";
import { PositionNotFoundError } from "@backend/directory/domain/employment/errors";
import { type PositionFuzzyQueryDto, PositionMemberCountDetailSchema, type PositionSearchResult } from "./admin-schema";
import type { PositionRepository } from "./internal/postgres";

export function createPositionQueries<
  Repository extends Pick<PositionRepository, "searchPositionsFuzzy" | "getPositionDetailByCode">,
>(deps: { positionRepository: Repository; customAttributeDefinitions: CustomAttributeRepository }) {
  async function searchPositionsFuzzy(input: PositionFuzzyQueryDto): Promise<PositionSearchResult> {
    return await deps.positionRepository.searchPositionsFuzzy(input);
  }

  async function getPositionDetailByCode(posCode: string, includeCustomAttributes = false) {
    const pos = await deps.positionRepository.getPositionDetailByCode(posCode);
    if (pos === null) {
      throw new PositionNotFoundError("岗位不存在");
    }
    const {
      customAttributes,
      customAttributeDefinitions: _definitions,
      ...detail
    } = PositionMemberCountDetailSchema.parse(pos);
    return {
      ...detail,
      ...(includeCustomAttributes
        ? await readActiveCustomAttributes(deps.customAttributeDefinitions, "position", customAttributes ?? {})
        : undefined),
    };
  }

  return { getPositionDetailByCode, searchPositionsFuzzy };
}

export type PositionQueries = ReturnType<typeof createPositionQueries>;

export { createPositionRepository, type PositionRepository } from "./internal/postgres";
