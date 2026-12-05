import { createPositionCommands, type PositionCommandDeps } from "./admin-commands";
import { createPositionQueries } from "./admin-queries";

export { bindPositionParticipants, createPositionCommands, type PositionCommands } from "./admin-commands";
export { createPositionQueries, createPositionRepository, type PositionQueries } from "./admin-queries";
export {
  PositionCodeExistsError,
  PositionCreateDtoSchema,
  PositionDetailSchema,
  PositionDtoSchema,
  PositionHasEmploymentError,
  PositionMemberCountDetailSchema,
  PositionNotFoundError,
  PositionPaginationQueryDtoSchema,
  PositionUpdateDtoSchema,
} from "./admin-schema";

export function createPositionAdmin(source: PositionCommandDeps, queries: Parameters<typeof createPositionQueries>[0]) {
  return { ...createPositionQueries(queries), ...createPositionCommands(source) };
}
