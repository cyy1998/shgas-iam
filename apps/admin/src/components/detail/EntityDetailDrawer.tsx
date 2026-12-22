import { Alert, Button, Drawer, Skeleton, Tabs, theme } from "antd";
import type { ReactNode } from "react";
import { useState } from "react";
import styles from "./DetailDrawer.module.less";

type LoadError = {
  title: string;
  description?: string;
  type?: "error" | "warning";
};

type Props = {
  open: boolean;
  onClose: () => void;
  busy?: boolean;
  rootClassName?: string;
  title: ReactNode;
  extra?: ReactNode;
  loading: boolean;
  hasDetail: boolean;
  loadError?: LoadError;
  onRetry?: () => void;
  empty?: ReactNode;
  detailsLabel: string;
  detailsContent: ReactNode;
  auditLogContent?: ReactNode;
  activeTab?: string;
  onActiveTabChange?: (tab: string) => void;
};

export default function EntityDetailDrawer({
  open,
  onClose,
  busy = false,
  rootClassName,
  title,
  extra,
  loading,
  hasDetail,
  loadError,
  onRetry,
  empty,
  detailsLabel,
  detailsContent,
  auditLogContent,
  activeTab,
  onActiveTabChange,
}: Props) {
  const { token } = theme.useToken();
  const [internalTab, setInternalTab] = useState("details");
  const currentTab = activeTab ?? internalTab;

  const handleTabChange = (nextTab: string) => {
    if (busy) return;
    if (onActiveTabChange) onActiveTabChange(nextTab);
    else setInternalTab(nextTab);
  };

  return (
    <Drawer
      rootClassName={rootClassName}
      size={840}
      open={open}
      onClose={onClose}
      closable={!busy}
      keyboard={!busy}
      mask={{ closable: !busy }}
      destroyOnHidden
      classNames={{ header: styles["drawer-header"], extra: styles["drawer-actions"] }}
      styles={{
        header: { padding: "14px 20px" },
        body: { padding: "16px 20px", background: token.colorBgLayout },
      }}
      title={title}
      extra={extra}
    >
      {busy && <span role="status">正在保存，完成后可切换标签页或关闭详情。</span>}
      {loading && !hasDetail ? <Skeleton active /> : null}
      {loadError && (
        <Alert
          type={loadError.type ?? (hasDetail ? "warning" : "error")}
          showIcon
          title={loadError.title}
          description={loadError.description}
          action={
            onRetry && (
              <Button loading={loading} onClick={onRetry}>
                重试
              </Button>
            )
          }
        />
      )}
      {!loading && !hasDetail && !loadError ? empty : null}
      {hasDetail && (
        <Tabs
          activeKey={currentTab}
          onChange={handleTabChange}
          items={[
            {
              key: "details",
              label: detailsLabel,
              children: <div className={styles.content}>{detailsContent}</div>,
            },
            ...(auditLogContent
              ? [
                  {
                    key: "logs",
                    label: "操作日志",
                    disabled: busy,
                    children: (
                      <section
                        aria-label="操作日志"
                        className={styles.section}
                        style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
                      >
                        {auditLogContent}
                      </section>
                    ),
                  },
                ]
              : []),
          ]}
        />
      )}
    </Drawer>
  );
}
