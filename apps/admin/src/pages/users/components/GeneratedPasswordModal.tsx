import { copyTextToClipboard } from "@admin/utils/clipboard";
import { CheckOutlined, CopyOutlined } from "@ant-design/icons";
import { Button, Modal, message, Typography, theme } from "antd";
import { type ReactNode, useState } from "react";

type Options = {
  title: string;
  password: string;
  extra?: ReactNode;
};

function GeneratedPasswordContent({ password, extra }: Pick<Options, "password" | "extra">) {
  const { token } = theme.useToken();
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);

  const copyPassword = async () => {
    setCopying(true);
    const success = await copyTextToClipboard(password);
    setCopying(false);
    setCopied(success);
    if (!success) message.error("复制失败，请手动选中密码复制");
  };

  return (
    <div>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
        请复制密码并转交给用户，关闭后将不再显示。
      </Typography.Paragraph>
      <div
        style={{
          padding: "10px 12px",
          background: token.colorPrimaryBg,
          border: `1px solid ${token.colorPrimaryBorder}`,
          borderRadius: token.borderRadiusLG,
        }}
      >
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          用户密码
        </Typography.Text>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "6px 12px",
            margin: "4px 0 0",
          }}
        >
          <span
            style={{
              flex: "1 1 160px",
              minWidth: 0,
              fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
              fontSize: 20,
              fontWeight: 600,
              lineHeight: 1.4,
              letterSpacing: "0.04em",
              overflowWrap: "anywhere",
              whiteSpace: "pre-wrap",
              userSelect: "all",
            }}
          >
            {password}
          </span>
          <Button
            size="small"
            aria-label={copied ? "已复制" : "复制密码"}
            icon={copied ? <CheckOutlined aria-hidden /> : <CopyOutlined aria-hidden />}
            onClick={copyPassword}
            loading={copying}
          >
            {copied ? "已复制" : "复制密码"}
          </Button>
        </div>
      </div>
      {extra && <div style={{ marginTop: 12 }}>{extra}</div>}
    </div>
  );
}

export function showGeneratedPassword({ title, password, extra }: Options) {
  Modal.info({
    title,
    width: 480,
    content: <GeneratedPasswordContent password={password} extra={extra} />,
    okText: "我已复制",
  });
}
