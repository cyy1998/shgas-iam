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
