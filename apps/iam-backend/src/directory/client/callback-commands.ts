import type { Database } from "@backend/platform/db";
import { ClientCodeSchema, ClientSsoCustomConfigSchema, ClientSsoProtocol } from "@iam/contracts-core";
import { ClientNotFoundError, normalizeClientSsoConfig, validateRedirectUrlPattern } from "../domain/client";
import { createClientRepository } from "./internal/postgres";

export class ClientCallbackUsageError extends Error {}

export interface ClientCallbackChange {
  clientCode: string;
  callback: string;
  redirect: string;
}

export function parseClientCallbackChange(change: ClientCallbackChange) {
  const { clientCode } = change;
  if (!ClientCodeSchema.safeParse(clientCode).success) throw new ClientCallbackUsageError("--client 编码不合法");
  if (!ClientSsoCustomConfigSchema.shape.callbackEndpoints.element.safeParse(change.callback).success) {
    throw new ClientCallbackUsageError("--callback 必须是无凭据、fragment 或通配符的完整 HTTP(S) 地址");
  }
  const callback = new URL(change.callback).href;
  const redirect = change.redirect.trim();
  if (!validateRedirectUrlPattern(redirect).ok) {
    throw new ClientCallbackUsageError("--redirect 必须是合法的重定向地址模式");
  }
  return { clientCode, callback, redirect };
}

export function createClientCallbackCommands(deps: {
  db: Database;
  invalidateClientCache: (client: { clientCode: string; clientSecret: string }) => Promise<void>;
  signal?: AbortSignal;
}) {
  async function apply(mode: "add" | "remove", rawChange: ClientCallbackChange) {
    const { clientCode, callback, redirect } = parseClientCallbackChange(rawChange);
    function update(values: string[], value: string) {
      if (mode === "remove") return values.filter((item) => item !== value);
      return values.includes(value) ? values : [...values, value];
    }

    const { client, result } = await deps.db.transaction(async (tx) => {
      const repo = createClientRepository(tx);
      const client = await repo.lockClient(clientCode);
      deps.signal?.throwIfAborted();
      if (!client) throw new ClientNotFoundError();
      const current = client.ssoConfig && normalizeClientSsoConfig(client.ssoConfig);
      if (current?.protocol !== ClientSsoProtocol.CustomSso) {
        throw new ClientCallbackUsageError("客户端未配置 Custom SSO，无法维护回调地址");
      }
      const callbackEndpoints = update(current.callbackEndpoints, callback);
      const validRedirectUrls = update(current.validRedirectUrls, redirect);
      if (!callbackEndpoints.length || !validRedirectUrls.length) {
        throw new ClientCallbackUsageError("callbackEndpoints 和 validRedirectUrls 均须至少保留一条");
      }
      const changed =
        callbackEndpoints.length !== current.callbackEndpoints.length ||
        validRedirectUrls.length !== current.validRedirectUrls.length;
      if (changed) {
        const ssoConfig = normalizeClientSsoConfig({ ...current, callbackEndpoints, validRedirectUrls });
        if (!(await repo.updateSsoFields(clientCode, { ssoConfig }))) throw new ClientNotFoundError();
        deps.signal?.throwIfAborted();
      }
      return {
        client,
        result: { changed, callbackCount: callbackEndpoints.length, redirectCount: validRedirectUrls.length },
      };
    });
    // 重跑时即使配置未变，也要补偿上次提交后失败的缓存驱逐。
    await deps.invalidateClientCache(client);
    return result;
  }
  return {
    addCallback: (change: ClientCallbackChange) => apply("add", change),
    removeCallback: (change: ClientCallbackChange) => apply("remove", change),
  };
}
