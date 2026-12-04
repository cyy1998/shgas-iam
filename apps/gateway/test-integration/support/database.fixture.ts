import { afterAll, beforeAll, beforeEach } from "bun:test";
import type { ClientStatus } from "@iam/contracts-core";
import { createPostgresTestHarness, type PostgresTestHarness } from "@iam/test-support/postgres-test-harness";

export function useGatewayTestDatabase() {
  let database: PostgresTestHarness;
  beforeAll(async () => {
    database = await createPostgresTestHarness();
  });
  beforeEach(async () => {
    await database.reset();
  });
  afterAll(async () => {
    await database?.close();
  });
  return () => database;
}

export async function seedGatewayClient(
  database: PostgresTestHarness,
  input: { clientCode: string; clientName: string; clientSecret: string; status: ClientStatus },
) {
  await database.sql`
    INSERT INTO client (client_code, client_name, client_secret, status, ext_attributes)
    VALUES (${input.clientCode}, ${input.clientName}, ${input.clientSecret}, ${input.status}, '{}'::jsonb)
  `;
}
