import type { ClientSsoDetail } from "@admin/services/client-sso";
import { ClientSsoProtocol, OidcClientType } from "@iam/contracts-core";
import { Modal } from "antd";

export function confirmClientSettingAction(title: string, content: string, okType?: "danger") {
  return new Promise<boolean>((resolve) => {
    Modal.confirm({
      title,
      content,
      okType,
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

export function disabledBy(reasonId?: string) {
  return { disabled: Boolean(reasonId), "aria-describedby": reasonId };
}

export function usesSsoSecret(config: ClientSsoDetail["ssoConfig"]) {
  return (
    config !== null &&
    (config.protocol === ClientSsoProtocol.CustomSso || config.clientType === OidcClientType.Confidential)
  );
}
