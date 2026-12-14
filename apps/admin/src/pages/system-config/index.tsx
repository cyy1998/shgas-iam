import { listSystemConfigSections } from "@admin/services/system-config";
import { PageContainer } from "@ant-design/pro-components";
import type { SystemConfigSectionRecord as SystemConfigSection } from "@iam/contracts-directory";
import { Alert, App, Button, Flex, Spin } from "antd";
import { useEffect, useState } from "react";
import SystemConfigSectionForm from "./SystemConfigSectionForm";

type PageState = { kind: "loading" | "failed" } | { kind: "ready"; sections: SystemConfigSection[] };

export default function SystemConfigPage() {
  const [state, setState] = useState<PageState>({ kind: "loading" });

  useEffect(() => {
    if (state.kind !== "loading") return;
    const controller = new AbortController();
    void listSystemConfigSections(controller.signal).then(
      (sections) => {
        if (!controller.signal.aborted) setState({ kind: "ready", sections });
      },
      () => {
        if (!controller.signal.aborted) setState({ kind: "failed" });
      },
    );
    return () => controller.abort();
  }, [state.kind]);

  return (
    <PageContainer title="系统配置" breadcrumbRender={false}>
      {state.kind === "loading" && <Spin aria-label="正在加载系统配置" />}
      {state.kind === "failed" && (
        <Alert
          type="error"
          showIcon
          title="系统配置加载失败"
          action={<Button onClick={() => setState({ kind: "loading" })}>重试</Button>}
        />
      )}
      {state.kind === "ready" && (
        <App>
          <Flex vertical gap="large">
            {state.sections.map((section) => (
              <SystemConfigSectionForm key={section.sectionKey} initialSection={section} />
            ))}
          </Flex>
        </App>
      )}
    </PageContainer>
  );
}
