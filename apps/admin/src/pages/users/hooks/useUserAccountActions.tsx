import { useSingleFlight } from "@admin/hooks/useSingleFlight";
import { resignUser } from "@admin/services/employment";
import {
  deleteUser,
  type UserDetailVo,
  type UserWecomExternalBinding,
  unlinkUserWecom,
  unlinkUserWecomExternalBinding,
  updateUserStatus,
} from "@admin/services/user";
import type { UserStatus } from "@iam/contracts-core";
import { Modal, message } from "antd";

type Options = {
  detail: UserDetailVo | null;
  onChanged: () => Promise<void>;
  onDeleted: () => Promise<void>;
  onError: (error: unknown) => void;
};

export function useUserAccountActions({ detail, onChanged, onDeleted, onError }: Options) {
  const { active: changingStatus, tryAcquire } = useSingleFlight();

  const onUnlinkWecom = (binding?: UserWecomExternalBinding) => {
    if (!detail?.allowedActions.unlinkWecom?.allowed) return;
    if (binding ? !detail.externalWecomBindings?.some(({ id }) => id === binding.id) : !detail.wxId) return;
    Modal.confirm({
      title: `解除 ${detail.name} 的企业微信绑定？`,
      content: (
        <>
          {binding && (
            <div>
              所选身份 {binding.maskedOpenId}（#{binding.id}）
            </div>
          )}
          用户可重新扫码验证 IAM 账号并建立绑定。现有会话按原规则继续，可在会话管理中撤销。
        </>
      ),
      okText: "确认解绑",
      okType: "danger",
      onOk: async () => {
        try {
          const outcome = binding
            ? await unlinkUserWecomExternalBinding(detail.username, binding.id)
            : await unlinkUserWecom(detail.username);
          if (outcome.changed) message.success("企业微信绑定已解除");
          else message.info("所选企业微信绑定已解除");
        } catch (error) {
          onError(error);
          return;
        }
        await onChanged();
      },
    });
  };

  const onStatusChange = async (status: UserStatus) => {
    if (!detail) return;
    const release = tryAcquire();
    if (!release) return;
    try {
      try {
        const outcome = await updateUserStatus(detail.username, status);
        if (outcome.changed) message.success("状态已更新");
        else message.info("状态无需修改");
      } catch (err) {
        onError(err);
        return;
      }
      await onChanged();
    } finally {
      release();
    }
  };

  const onDelete = () => {
    if (!detail) return;
    Modal.confirm({
      title: `删除用户 ${detail.name}？`,
      content:
        "软删除后用户将不再可见。存在开放任职或未结束的应用委托时无法删除，请先处理任职或在委托管理中结束相关委托。",
      okType: "danger",
      onOk: async () => {
        try {
          const outcome = await deleteUser(detail.username);
          if (outcome.changed) message.success("已删除");
          else message.info("无需删除");
        } catch (err) {
          onError(err);
          return;
        }
        await onDeleted();
      },
    });
  };

  const onResign = () => {
    if (!detail) return;
    Modal.confirm({
      title: `办理用户 ${detail.name} 离职？`,
      content: "该操作将结束全部开放任职并停用用户，已有 IAM 会话将同时失效。",
      okType: "danger",
      onOk: async () => {
        try {
          const outcome = await resignUser(detail.username);
          if (outcome.changed) message.success("离职已完成");
          else message.info("已处于离职状态，无需修改");
        } catch (err) {
          onError(err);
          return;
        }
        await onChanged();
      },
    });
  };

  return { changingStatus, onStatusChange, onUnlinkWecom, onDelete, onResign };
}
