import { apiClient } from "@admin/lib/api-client";
import { readTrpcErrorData } from "@admin/lib/rpc-error";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import type { AppRouter } from "@iam/contracts-directory/admin-router";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";

const client = apiClient.admin.clientSso;
type Inputs = inferRouterInputs<AppRouter>["admin"]["clientSso"];
type Outputs = inferRouterOutputs<AppRouter>["admin"]["clientSso"];
export type ClientSsoDetail = Outputs["detail"];
export type ClientSsoConfig = Inputs["selectProtocol"]["data"]["config"];
export type ClientSsoSecret = Outputs["readSecret"];

export class ClientSsoSecretReadError extends Error {}

export class ClientSsoMutationRejectedError extends Error {
  constructor(cause: unknown) {
    super("操作被拒绝，请检查输入和权限后再发起操作。", { cause });
    this.name = ClientSsoMutationRejectedError.name;
  }
}

async function runClientSsoMutation<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    const status = readTrpcErrorData(error)?.httpStatus;
    if (status !== undefined && status >= 400 && status < 500) {
      throw new ClientSsoMutationRejectedError(error);
    }
    throw error;
  }
}

export function getClientSsoDetail(clientCode: string) {
  return client.detail.query({ clientCode });
}

export function saveClientSso(clientCode: string, data: Inputs["save"]["data"]) {
  return runClientSsoMutation(() => client.save.mutate({ clientCode, data }));
}

export function selectClientSsoProtocol(clientCode: string, config: ClientSsoConfig) {
  return runClientSsoMutation(() => client.selectProtocol.mutate({ clientCode, data: { config } }));
}

export function setClientSsoEnabled(clientCode: string, enabled: boolean) {
  return runClientSsoMutation(() => client.setEnabled.mutate({ clientCode, data: { enabled } }));
}

export async function readClientSsoSecret(clientCode: string) {
  try {
    return await client.readSecret.mutate({ clientCode });
  } catch (error) {
    throw new ClientSsoSecretReadError(
      readTrpcErrorData(error)?.serviceCode === DirectoryErrorCode.AdminClientSecretReadAuditFailed
        ? "读取审计未确认，未交付 Secret。可主动重新读取当前值。"
        : "当前 Secret 未取得，可能是响应丢失或权限不足。可核对权限后主动重新读取；不会自动轮换或重试。",
    );
  }
}

export function rotateClientSsoSecret(clientCode: string) {
  return runClientSsoMutation(() => client.rotateSecret.mutate({ clientCode }));
}
