import { resetUserPassword } from "@admin/services/user";
import { Modal, message, Typography } from "antd";
import { showGeneratedPassword } from "./GeneratedPasswordModal";

type Args = {
  username: string;
  name?: string;
  onSuccess: () => Promise<void>;
};

export function confirmResetPassword({ username, name, onSuccess }: Args) {
  Modal.confirm({
    title: `重置 ${name ?? username} 的密码？`,
    content: "确认后将生成新的随机密码，请做好交接准备。",
    okType: "danger",
    okText: "重置",
    onOk: async () => {
      let outcome: Awaited<ReturnType<typeof resetUserPassword>>;
      try {
        outcome = await resetUserPassword(username);
      } catch (err) {
        message.error(err instanceof Error ? err.message : "重置失败");
        return;
      }
      showGeneratedPassword({
        title: "新密码已生成",
        password: outcome.result,
        extra: (
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            原有 IAM 会话已失效。重置本人密码时，仅保留当前管理会话。
          </Typography.Text>
        ),
      });
      try {
        await onSuccess();
      } catch {
        message.warning("操作已完成，但详情刷新失败");
      }
    },
  });
}
