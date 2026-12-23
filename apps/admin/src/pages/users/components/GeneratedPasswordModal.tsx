import { OneTimePassword } from "@admin/components/OneTimeCredential";
import { Modal, Typography } from "antd";
import type { ReactNode } from "react";

type Options = {
  title: string;
  password: string;
  extra?: ReactNode;
};

export function showGeneratedPassword({ title, password, extra }: Options) {
  const dialog = Modal.info({
    title,
    width: 480,
    keyboard: false,
    footer: null,
    content: (
      <>
        <OneTimePassword value={password} onDismiss={() => dialog.destroy()} />
        <div style={{ marginTop: 12 }}>
          <Typography.Text>请将密码安全转交给用户。</Typography.Text>
          {extra}
        </div>
      </>
    ),
  });
}
