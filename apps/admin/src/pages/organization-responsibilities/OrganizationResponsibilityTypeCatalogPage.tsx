import {
  listOrganizationResponsibilityTypes,
  type OrganizationResponsibilityTypeView,
} from "@admin/services/organization-responsibility";
import { PageContainer } from "@ant-design/pro-components";
import { Alert, Button, Card, Table, Tag, Typography } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";

export default function OrganizationResponsibilityTypeCatalogPage() {
  const [catalog, setCatalog] = useState<OrganizationResponsibilityTypeView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const types = await listOrganizationResponsibilityTypes();
      if (requestId === requestIdRef.current) setCatalog(types);
    } catch (err: unknown) {
      if (requestId === requestIdRef.current) {
        setError(err instanceof Error ? err.message : "加载责任类型目录失败");
      }
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      requestIdRef.current += 1;
    };
  }, [load]);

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
          <Alert type="error" showIcon title={error} action={<Button onClick={() => void load()}>重试</Button>} />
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
