import StatusTag from "@admin/components/StatusTag";
import { ClientAdmissionSettings } from "@admin/pages/clients/ClientAdmissionSettings";
import { ClientSsoSettings } from "@admin/pages/clients/ClientSsoPage";
import BasicSettings from "@admin/pages/clients/components/BasicSettings";
import { ClientDetailError, ClientDetailErrorKind, type ClientDetailVo, getClient } from "@admin/services/client";
import { ArrowLeftOutlined } from "@ant-design/icons";
import { PageContainer } from "@ant-design/pro-components";
import { Alert, Button, Card, message, Result, Space, Tabs, Typography } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import styles from "./ClientSettings.module.less";
import { useClientDraftGuard } from "./useClientDraftGuard";

type ClientSection = "basic" | "sso" | "admission";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; client: ClientDetailVo }
  | { status: "not-found" }
  | { status: "error" };

const sections = new Set<ClientSection>(["basic", "sso", "admission"]);

function parseSection(search: string): ClientSection {
  const value = new URLSearchParams(search).get("section");
  return sections.has(value as ClientSection) ? (value as ClientSection) : "basic";
}

export default function ClientEditPage() {
  const params = useParams<{ clientCode: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const clientCode = params.clientCode ?? "";
  const section = parseSection(location.search);
  const [deletionCommitted, setDeletionCommitted] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>({
    status: "loading",
  });
  const [dirty, setDirty] = useState(false);
  const [discardRevision, setDiscardRevision] = useState(0);
  const deleted = useRef(false);

  const loadClient = useCallback(async () => {
    try {
      const client = await getClient(clientCode);
      setLoadState({ status: "ready", client });
    } catch (error) {
      setLoadState({
        status:
          error instanceof ClientDetailError && error.kind === ClientDetailErrorKind.NotFound ? "not-found" : "error",
      });
    }
  }, [clientCode]);

  const refreshClient = useCallback(async () => {
    try {
      const client = await getClient(clientCode);
      setLoadState({ status: "ready", client });
    } catch {
      message.error("操作已成功，但应用详情刷新失败，请重试加载。");
    }
  }, [clientCode]);

  const handleDeletionCommitted = async () => {
    setDeletionCommitted(true);
    await loadClient();
  };

  const deletionAlert = deletionCommitted ? (
    <Alert type="warning" showIcon title="应用已删除，但终止会话失败。请联系管理员处理。" />
  ) : null;

  useEffect(() => {
    void loadClient();
  }, [loadClient]);

  useEffect(() => {
    const requested = new URLSearchParams(location.search).get("section");
    if (!sections.has(requested as ClientSection)) {
      void navigate(`/clients/${encodeURIComponent(clientCode)}/edit?section=basic`, { replace: true });
    }
  }, [clientCode, location.search, navigate]);

  const shouldBlock = useCallback(() => dirty && !deleted.current, [dirty]);
  useClientDraftGuard(shouldBlock, () => {
    setDirty(false);
    setDiscardRevision((current) => current + 1);
  });

  const goToSection = (nextSection: ClientSection) => {
    if (nextSection === section) return;
    void navigate(`/clients/${encodeURIComponent(clientCode)}/edit?section=${nextSection}`);
  };

  const goBack = () => void navigate("/clients");

  const leaveAfterDelete = () => {
    deleted.current = true;
    void navigate("/clients");
  };

  if (loadState.status === "loading") {
    return (
      <PageContainer title={false} breadcrumbRender={false}>
        <Card loading data-testid="client-edit-loading" />
      </PageContainer>
    );
  }

  if (loadState.status === "not-found") {
    return (
      <PageContainer title={false} breadcrumbRender={false}>
        {deletionAlert}
        <Result
          status="404"
          title="应用不存在"
          subTitle={`找不到应用 ${clientCode}，它可能已被删除。`}
          extra={
            <Button type="primary" onClick={() => void navigate("/clients")}>
              返回应用列表
            </Button>
          }
        />
      </PageContainer>
    );
  }

  if (loadState.status === "error") {
    return (
      <PageContainer title={false} breadcrumbRender={false}>
        {deletionAlert}
        <Result
          status="error"
          title="应用详情加载失败"
          subTitle="请检查网络后重试。"
          extra={
            <Space>
              <Button onClick={() => void navigate("/clients")}>返回应用列表</Button>
              <Button type="primary" onClick={() => void loadClient()}>
                重试
              </Button>
            </Space>
          }
        />
      </PageContainer>
    );
  }

  const client = loadState.client;

  return (
    <PageContainer
      className={styles.page}
      breadcrumbRender={false}
      title={client.clientName}
      subTitle={
        <Space>
          <Typography.Text type="secondary">{client.clientCode}</Typography.Text>
          <StatusTag domain="client" status={client.status} />
        </Space>
      }
      extra={
        <Button icon={<ArrowLeftOutlined />} onClick={goBack}>
          返回应用列表
        </Button>
      }
    >
      {deletionAlert}
      <Tabs
        destroyOnHidden
        activeKey={section}
        onChange={(key) => goToSection(key as ClientSection)}
        items={[
          {
            key: "basic",
            label: "基础信息",
            children: (
              <BasicSettings
                key={discardRevision}
                client={client}
                onDirtyChange={setDirty}
                onDeletionCommitted={handleDeletionCommitted}
                onMutated={refreshClient}
                onDeleted={leaveAfterDelete}
              />
            ),
          },
          {
            key: "sso",
            label: "SSO 配置",
            children: <ClientSsoSettings key={discardRevision} onDirtyChange={setDirty} />,
          },
          {
            key: "admission",
            label: "应用准入",
            children: (
              <ClientAdmissionSettings
                key={`${clientCode}:${discardRevision}`}
                clientCode={clientCode}
                onDirtyChange={setDirty}
              />
            ),
          },
        ]}
      />
    </PageContainer>
  );
}
