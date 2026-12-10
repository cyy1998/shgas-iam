import StatusTag from "@admin/components/StatusTag";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import { ClientAdmissionSettings } from "@admin/pages/clients/ClientAdmissionSettings";
import { ClientSsoSettings } from "@admin/pages/clients/ClientSsoPage";
import BasicSettings from "@admin/pages/clients/components/BasicSettings";
import { ClientDetailError, ClientDetailErrorKind, type ClientDetailVo, getClient } from "@admin/services/client";
import { ArrowLeftOutlined } from "@ant-design/icons";
import { PageContainer } from "@ant-design/pro-components";
import { Alert, Button, Card, Result, Space, Tabs, Typography } from "antd";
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
  const { clientCode = "" } = useParams<{ clientCode: string }>();
  return <ClientEditor key={clientCode} clientCode={clientCode} />;
}

function ClientEditor({ clientCode }: { clientCode: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const section = parseSection(location.search);
  const [loadState, setLoadState] = useState<LoadState>({
    status: "loading",
  });
  const [dirty, setDirty] = useState(false);
  const [discardRevision, setDiscardRevision] = useState(0);
  const [refreshState, setRefreshState] = useState<"idle" | "refreshing" | "error" | "retrying">("idle");
  const deleted = useRef(false);
  const mounted = useRef(false);
  const clientRequests = useRequestSequence();

  const loadClient = useCallback(async () => {
    if (!mounted.current) return;
    const request = clientRequests.start();
    setLoadState({ status: "loading" });
    setRefreshState("idle");
    try {
      const client = await getClient(clientCode);
      if (!request.isCurrent()) return;
      setLoadState({ status: "ready", client });
    } catch (error) {
      if (!request.isCurrent()) return;
      setLoadState({
        status:
          error instanceof ClientDetailError && error.kind === ClientDetailErrorKind.NotFound ? "not-found" : "error",
      });
    }
  }, [clientCode, clientRequests]);

  const refreshClient = useCallback(
    async (retry = false) => {
      if (!mounted.current) return;
      const request = clientRequests.start();
      setRefreshState(retry ? "retrying" : "refreshing");
      try {
        const client = await getClient(clientCode);
        if (!request.isCurrent()) return;
        setLoadState({ status: "ready", client });
        setRefreshState("idle");
      } catch {
        if (request.isCurrent()) setRefreshState("error");
      }
    },
    [clientCode, clientRequests],
  );

  useEffect(() => {
    mounted.current = true;
    deleted.current = false;
    void loadClient();
    return () => {
      mounted.current = false;
      clientRequests.invalidate();
    };
  }, [loadClient, clientRequests]);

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
      {(refreshState === "error" || refreshState === "retrying") && (
        <Alert
          type="warning"
          showIcon
          title="操作已成功，但应用详情刷新失败。"
          action={
            <Button loading={refreshState === "retrying"} onClick={() => void refreshClient(true)}>
              重新加载详情
            </Button>
          }
        />
      )}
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
                key={`${clientCode}:${discardRevision}`}
                client={client}
                mutationsDisabled={refreshState !== "idle"}
                onDirtyChange={setDirty}
                onMutated={refreshClient}
                onDeleted={leaveAfterDelete}
              />
            ),
          },
          {
            key: "sso",
            label: "SSO 配置",
            children: <ClientSsoSettings key={`${clientCode}:${discardRevision}`} onDirtyChange={setDirty} />,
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
