import type { Sql } from "postgres";
import type { GatewayClientCredential, GatewayCredentialReader } from "../services/gateway/gateway.port";

export function createClientCredentialReader(sql: Sql): GatewayCredentialReader {
  return {
    async readByClientCode(clientCode) {
      const [record] = await sql<GatewayClientCredential[]>`
        SELECT client_secret AS "clientSecret", status, is_delete AS "isDelete"
        FROM client
        WHERE client_code = ${clientCode}
        LIMIT 1
      `;
      return record ?? null;
    },
  };
}
