import {
  listOrganizationResponsibilityTypes,
  type OrganizationResponsibilityTypeView,
} from "@admin/services/organization-responsibility";
import { PageContainer } from "@ant-design/pro-components";
import { Alert, Button, Card, Table, Tag, Typography } from "antd";
import { useEffect, useState } from "react";

export default function OrganizationResponsibilityTypeCatalogPage() {
  const [catalog, setCatalog] = useState<OrganizationResponsibilityTypeView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const reload = () => {
    setLoading(true);
    setError(null);
    setAttempt((current) => current + 1);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retrying repeats the current catalog query.
  useEffect(() => {
    let active = true;
    listOrganizationResponsibilityTypes()
      .then((types) => {
        if (active) setCatalog(types);
      })
      .catch((error: unknown) => {
        if (active) {
          setError(error instanceof Error ? error.message : "加载责任类型目录失败");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [attempt]);

  return (
    <PageContainer title={false} breadcrumbRender={false}>
      <Card size="small">
        <Alert
          type="info"
          showIcon
          title="责任类型由 IAM 受控发布维护，管理端不可新增、修改或删除。"
          style={{ marginBottom: 16 }}
        />
        {error ? (
          <Alert type="error" showIcon title={error} action={<Button onClick={reload}>重试</Button>} />
        ) : (
          <Table<OrganizationResponsibilityTypeView>
            size="small"
            scroll={{ x: 680 }}
            rowKey="code"
            loading={loading}
            dataSource={catalog}
            pagination={false}
            columns={[
              {
                title: "Code",
                dataIndex: "code",
                render: (code) => <Typography.Text code>{code}</Typography.Text>,
              },
              { title: "名称", dataIndex: "name" },
              { title: "说明", dataIndex: "description" },
              {
                title: "任命基数",
                dataIndex: "assignmentCardinality",
                render: (cardinality: OrganizationResponsibilityTypeView["assignmentCardinality"]) => (
                  <Tag>{cardinality}</Tag>
                ),
              },
              { title: "展示顺序", dataIndex: "displayOrder" },
            ]}
          />
        )}
      </Card>
    </PageContainer>
  );
}
