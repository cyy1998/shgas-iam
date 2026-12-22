import { copyTextToClipboard } from "@admin/utils/clipboard";
import { CheckOutlined, CopyOutlined } from "@ant-design/icons";
import { Button, Space, theme } from "antd";
import { useState } from "react";
import { useBeforeUnload } from "react-router";
import { confirmCredentialSaved } from "./credentialConfirmation";

export type CopyStatus = "idle" | "copying" | "copied" | "failed";

type Props = {
  kind: "password" | "secret";
  value: string;
  status: CopyStatus;
  onStatusChange: (status: CopyStatus) => void;
  onDismiss: () => void;
};

export function OneTimeCredential({ kind, value, status, onStatusChange, onDismiss }: Props) {
  const { token } = theme.useToken();
  const isPassword = kind === "password";
  const title = isPassword ? "用户新密码" : "新 SSO Secret 明文";
  const copied = status === "copied";
  const copyLabel = isPassword ? "复制密码" : "复制 Secret";
  const feedback = {
    idle: "",
    copying: "正在复制…",
    copied: "已复制到剪贴板",
    failed: isPassword ? "复制失败，请手动选中密码复制" : "复制失败，请手动选中 Secret 复制",
  };

  async function copy() {
    onStatusChange("copying");
    onStatusChange((await copyTextToClipboard(value)) ? "copied" : "failed");
  }

  return (
    <section
      aria-label={title}
      style={{
        padding: token.padding,
        background: token.colorPrimaryBg,
        border: `1px solid ${token.colorPrimaryBorder}`,
        borderRadius: token.borderRadiusLG,
        color: token.colorTextBase,
      }}
    >
      <strong>{title}</strong>
      <div>只显示一次，{isPassword ? "关闭" : "隐藏"}后无法再次查看。请立即安全保存。</div>
      <div
        style={{
          marginBlock: token.marginSM,
          fontFamily: token.fontFamilyCode,
          fontSize: token.fontSizeHeading4,
          fontWeight: token.fontWeightStrong,
          overflowWrap: "anywhere",
          whiteSpace: "pre-wrap",
          userSelect: "all",
        }}
      >
        {value}
      </div>
      <Space wrap>
        <Button
          type="primary"
          aria-label={copied ? "已复制" : copyLabel}
          icon={copied ? <CheckOutlined aria-hidden /> : <CopyOutlined aria-hidden />}
          loading={status === "copying"}
          onClick={copy}
        >
          {copied ? "已复制" : copyLabel}
        </Button>
        <Button onClick={() => (copied ? onDismiss() : confirmCredentialSaved(onDismiss))}>
          {isPassword ? "关闭" : "隐藏 Secret"}
        </Button>
        <span role="status" aria-label="复制结果">
          {feedback[status]}
        </span>
      </Space>
    </section>
  );
}

export function OneTimePassword({ value, onDismiss }: Pick<Props, "value" | "onDismiss">) {
  const [status, setStatus] = useState<CopyStatus>("idle");
  useBeforeUnload((event) => {
    if (status !== "copied") event.preventDefault();
  });
  return (
    <OneTimeCredential kind="password" value={value} status={status} onStatusChange={setStatus} onDismiss={onDismiss} />
  );
}
