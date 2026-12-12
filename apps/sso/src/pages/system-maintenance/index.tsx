import { ReloadOutlined, ToolOutlined } from "@ant-design/icons";
import { ClientStatus } from "@iam/contracts-core";
import { BrandHeader } from "@sso/components/BrandHeader";
import { reportServiceError } from "@sso/components/feedback";
import { clientStatus } from "@sso/services/open";
import { assignBrowserLocation } from "@sso/utils/navigation";
import { getMaintenanceRetryTarget, getQuery } from "@sso/utils/url";
import { Button, message, Spin } from "antd";
import { useState } from "react";
import "./index.less";

export default function SystemMaintenancePage() {
  const [loading, setLoading] = useState(false);

  const handleRetry = async () => {
    const clientCode = getQuery("client");
    const target = getMaintenanceRetryTarget(clientCode);
    if (target === null) {
      message.warning("无法安全重试，请从业务系统重新发起登录。");
      return;
    }
    if (!clientCode?.trim()) {
      assignBrowserLocation(target);
      return;
    }

    setLoading(true);
    try {
      const data = await clientStatus({ clientCode });
      if (!data || data.status !== ClientStatus.Maintenance) {
        assignBrowserLocation(target);
      }
    } catch (error) {
      reportServiceError(error, "暂时无法检查维护状态，请重试");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="maintenance-page">
      <div className="maintenance-shell">
        <section className="maintenance-hero" aria-label="业务系统维护中">
          <BrandHeader />

          <div className="hero-copy">
            <h1>业务系统维护中</h1>
          </div>
        </section>

        <Spin spinning={loading}>
          <div className="maintenance-card">
            <div className="status-icon">
              <ToolOutlined />
            </div>
            <div className="maintenance-title">业务系统维护中</div>
            <Button
              className="maintenance-submit"
              icon={<ReloadOutlined />}
              type="primary"
              size="large"
              loading={loading}
              onClick={handleRetry}
            >
              刷新重试
            </Button>
          </div>
        </Spin>
      </div>
    </div>
  );
}
