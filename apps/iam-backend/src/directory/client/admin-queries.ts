import { ClientNotFoundError } from "@backend/directory/domain/client";
import { toClientAdminDetailDto, toClientAdminListDto } from "./admin-schema";
import type { ClientPaginationQueryDto } from "./internal/admin-types";
import type { ClientRepository } from "./internal/postgres";

export { createClientRepository } from "./internal/postgres";

export function createAdminClientQueries(clientRepository: ClientRepository) {
  async function searchClientsForAdmin(query: ClientPaginationQueryDto) {
    const { rows, total } = await clientRepository.searchClientsPaged(query);
    return {
      result: rows.map(toClientAdminListDto),
      total,
      pageNum: query.pageNum,
      pageSize: query.pageSize,
      pages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    };
  }

  async function getClientDetailByCode(clientCode: string) {
    const client = await clientRepository.getClientByCode(clientCode);
    if (client === null) throw new ClientNotFoundError("客户端不存在");
    return toClientAdminDetailDto(client);
  }

  return { searchClientsForAdmin, getClientDetailByCode };
}

export type AdminClientQueries = ReturnType<typeof createAdminClientQueries>;
