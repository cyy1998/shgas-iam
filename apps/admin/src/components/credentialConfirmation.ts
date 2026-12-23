import { Modal } from "antd";

export const credentialConfirmation = {
  title: "确认已保存明文？",
  content: "尚未复制成功，继续后将无法再次查看明文。",
  okText: "已手动保存，继续",
  cancelText: "返回复制",
  focusable: { autoFocusButton: "cancel" as const },
};

export function confirmCredentialSaved(proceed: () => void) {
  Modal.confirm({
    ...credentialConfirmation,
    onOk: proceed,
  });
}
