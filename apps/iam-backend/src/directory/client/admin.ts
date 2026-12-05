import { type AdminClientCommandDeps, createAdminClientCommands } from "./admin-commands";
import { createAdminClientQueries } from "./admin-queries";

export { type AdminClientCommands, bindAdminClientTransaction, createAdminClientCommands } from "./admin-commands";
export { type AdminClientQueries, createAdminClientQueries, createClientRepository } from "./admin-queries";
export {
  ClientCreateDtoSchema,
  ClientPaginationQueryDtoSchema,
  ClientStatusUpdateDtoSchema,
  ClientUpdateDtoSchema,
  toAdminClientRecord,
  toClientAdminDetailDto,
} from "./admin-schema";
export {
  type ClientAdmissionService,
  createClientAdmissionRepository,
  createClientAdmissionService,
} from "./admission-admin";
export {
  bindClientSsoTransaction,
  type ClientSsoService,
  type ClientSsoServiceDeps,
  createClientSsoRepository,
  createClientSsoService,
} from "./sso-admin";
export {
  ClientSsoDetailSchema,
  ClientSsoEnabledSchema,
  ClientSsoSaveSchema,
  ClientSsoSelectSchema,
  ClientSsoTargetSchema,
} from "./sso-schema";

export function createClientAdmin(deps: AdminClientCommandDeps) {
  return { ...createAdminClientQueries(deps.clientRepository), ...createAdminClientCommands(deps) };
}
