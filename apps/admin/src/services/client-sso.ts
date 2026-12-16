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
export type ClientSsoSecret = NonNullable<Outputs["selectProtocol"]["issuedSecret"]>;

export class ClientSsoMutationRejectedError extends Error {
  constructor(cause: unknown) {
    super(
      readTrpcErrorData(cause)?.serviceCode === DirectoryErrorCode.AdminClientSsoSecretOverlapActive
        ? "已有旧密钥处于重叠期，请核对最新状态后再决定是否强制轮换。"
        : "操作被拒绝，请检查输入和权限后再发起操作。",
      { cause },
    );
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

export function selectClientSsoProtocol(clientCode: string, config: ClientSsoConfig) {
  return runClientSsoMutation(() => client.selectProtocol.mutate({ clientCode, data: { config } }));
}

export function setClientSsoEnabled(clientCode: string, enabled: boolean) {
  return runClientSsoMutation(() => client.setEnabled.mutate({ clientCode, data: { enabled } }));
}

export function rotateClientSsoSecret(input: Inputs["rotateSecret"]) {
  return runClientSsoMutation(() => client.rotateSecret.mutate(input));
}

export function revokePreviousClientSsoSecret(clientCode: string) {
  return runClientSsoMutation(() => client.revokePreviousSecret.mutate({ clientCode }));
}

export function revokeAllClientSsoSecrets(clientCode: string) {
  return runClientSsoMutation(() => client.revokeAllSecrets.mutate({ clientCode }));
}
