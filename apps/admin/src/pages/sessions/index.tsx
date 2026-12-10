import { PageContainer } from "@ant-design/pro-components";
import { Tabs } from "antd";
import LoginRestrictionsTab from "./components/LoginRestrictionsTab";
import SessionRecordsTab from "./components/SessionRecordsTab";

export default function SessionsPage() {
  return (
    <PageContainer title={false} breadcrumbRender={false}>
      <Tabs
        defaultActiveKey="records"
        items={[
          {
            key: "records",
            label: "会话记录",
            children: <SessionRecordsTab />,
          },
          {
            key: "restrictions",
            label: "临时登录限制",
            children: <LoginRestrictionsTab />,
          },
        ]}
      />
    </PageContainer>
  );
}
