import type { AppRouter } from "@iam/contracts-directory/admin-router";
import { type APIRequestContext, type APIResponse, expect } from "@playwright/test";

type AdminProcedures = AppRouter["_def"]["record"]["admin"];
type ProcedureName<Kind extends "query" | "mutation"> = {
  [Group in keyof AdminProcedures]: {
    [Name in keyof AdminProcedures[Group]]: AdminProcedures[Group][Name] extends { _def: { type: Kind } }
      ? `admin.${Group}.${Name & string}`
      : never;
  }[keyof AdminProcedures[Group]];
}[keyof AdminProcedures];

type Procedure<Path> = Path extends `admin.${infer Group extends keyof AdminProcedures}.${infer Name}`
  ? Name extends keyof AdminProcedures[Group]
    ? AdminProcedures[Group][Name]
    : never
  : never;

type ProcedureTypes<Path> = Procedure<Path> extends { _def: { $types: infer Types } } ? Types : never;
export type AdminMutation = ProcedureName<"mutation">;
export type AdminRpcInput<Path> = ProcedureTypes<Path> extends { input: infer Input } ? Input : never;
type AdminRpcOutput<Path> = ProcedureTypes<Path> extends { output: infer Output } ? Output : never;
type AdminRpcOptions = { origin?: string; clientCode?: string };

async function readResult<Path>(response: APIResponse): Promise<AdminRpcOutput<Path>> {
  await expect(response).toBeOK();
  const body = await response.json();
  expect(body).toHaveProperty("result.data");
  return body.result.data;
}

export async function callAdminTrpcQuery<Path extends ProcedureName<"query">>(
  request: APIRequestContext,
  procedure: Path,
  input: AdminRpcInput<NoInfer<Path>>,
  { origin = "", clientCode = "iam-admin" }: AdminRpcOptions = {},
) {
  const search = input === undefined ? "" : `?${new URLSearchParams({ input: JSON.stringify(input) })}`;
  const response = await request.get(`${origin}/api/iam/rpc/${procedure}${search}`, {
    headers: { Client: clientCode },
  });
  return readResult<Path>(response);
}

export async function callAdminTrpcMutation<Path extends AdminMutation>(
  request: APIRequestContext,
  procedure: Path,
  input: AdminRpcInput<NoInfer<Path>>,
  { origin = "", clientCode = "iam-admin" }: AdminRpcOptions = {},
) {
  const response = await request.post(`${origin}/api/iam/rpc/${procedure}`, {
    headers: { Client: clientCode },
    data: input,
  });
  return readResult<Path>(response);
}
