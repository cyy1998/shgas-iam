import StatusTag from "@admin/components/StatusTag";
import { usePaginatedTableQuery } from "@admin/hooks/usePaginatedTableQuery";
import ClientFormModal from "@admin/pages/clients/components/ClientFormModal";
import { type ClientVo, searchClients } from "@admin/services/client";
import { PlusOutlined } from "@ant-design/icons";
import { type ActionType, PageContainer, type ProColumns, ProTable } from "@ant-design/pro-components";
import { ClientSsoProtocol, type ClientStatus, getClientStatusOptions } from "@iam/contracts-core";
import { Button, Input, message, Select, Tag } from "antd";
import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router";

type ClientFilters = { text?: string; status?: ClientStatus; ssoProtocol?: ClientSsoProtocol; ssoEnabled?: boolean };

export default function ClientsPage() {
  const navigate = useNavigate();
  const actionRef = useRef<ActionType>(null);
  const { filters, params, applyFilters, runRequest } = usePaginatedTableQuery<ClientFilters>({ actionRef });
  const [createOpen, setCreateOpen] = useState(false);
  const [searchText, setSearchText] = useState("");

  const handleError = (err: unknown) => message.error(err instanceof Error ? err.message : "操作失败");

  const columns: ProColumns<ClientVo>[] = [
    { title: "应用编码", dataIndex: "clientCode", width: 150 },
    { title: "应用名称", dataIndex: "clientName", width: 180 },
    { title: "访问地址", dataIndex: "url", ellipsis: true },
    {
      title: "全局状态",
      dataIndex: "status",
      width: 110,
      render: (_, row) => <StatusTag domain="client" status={row.status} />,
    },
    {
      title: "SSO 协议",
      dataIndex: "ssoProtocol",
      render: (_, row) => row.ssoConfig?.protocol ?? "未配置",
    },
    {
      title: "SSO 启用",
      dataIndex: "ssoEnabled",
      render: (_, row) => (
        <Tag color={row.ssoEnabled ? "success" : "default"}>{row.ssoEnabled ? "已启用" : "已停用"}</Tag>
      ),
    },
    {
      title: "创建时间",
      dataIndex: "createTime",
      width: 170,
      render: (_, row) => new Date(row.createTime).toLocaleString(),
    },
    {
      title: "操作",
      fixed: "right",
      valueType: "option",
      width: 90,
      render: (_, row) => [
        <Link key="edit" to={`/clients/${encodeURIComponent(row.clientCode)}/edit?section=basic`}>
          编辑
        </Link>,
      ],
    },
  ];

  return (
    <PageContainer title={false} breadcrumbRender={false}>
      <ProTable<ClientVo, typeof params>
        actionRef={actionRef}
        className="iam-admin-list"
        defaultSize="small"
        rowKey="clientCode"
        columns={columns}
        search={false}
        params={params}
        headerTitle={
          <div className="iam-admin-filters">
            <Input.Search
              className="iam-admin-search"
              aria-label="搜索应用"
              placeholder="搜索应用编码或名称"
              value={searchText}
              allowClear
              onChange={(event) => {
                setSearchText(event.target.value);
                if (!event.target.value) applyFilters((current) => ({ ...current, text: undefined }));
              }}
              onSearch={(text) => applyFilters((current) => ({ ...current, text: text.trim() || undefined }))}
            />
            <div className="iam-admin-filter-fields">
              <Select
                aria-label="全局状态"
                placeholder="全部状态"
                allowClear
                value={filters.status}
                options={getClientStatusOptions()}
                onChange={(status) => applyFilters((current) => ({ ...current, status }))}
              />
              <Select
                aria-label="SSO 协议"
                placeholder="全部协议"
                allowClear
                value={filters.ssoProtocol}
                options={[
                  { value: ClientSsoProtocol.Oidc, label: "OIDC" },
                  { value: ClientSsoProtocol.CustomSso, label: "Custom SSO" },
                ]}
                onChange={(ssoProtocol) => applyFilters((current) => ({ ...current, ssoProtocol }))}
              />
              <Select
                aria-label="SSO 启用"
                placeholder="SSO 启用状态"
                allowClear
                value={filters.ssoEnabled?.toString()}
                options={[
                  { value: "true", label: "已启用" },
                  { value: "false", label: "已停用" },
                ]}
                onChange={(value) =>
                  applyFilters((current) => ({
                    ...current,
                    ssoEnabled: value === undefined ? undefined : value === "true",
                  }))
                }
              />
            </div>
            {Object.values(filters).some((value) => value !== undefined) && (
              <Button
                type="text"
                onClick={() => {
                  setSearchText("");
                  applyFilters({});
                }}
              >
                重置
              </Button>
            )}
          </div>
        }
        scroll={{ x: 1080 }}
        pagination={{ defaultPageSize: 20, hideOnSinglePage: true, showSizeChanger: true }}
        request={({ current, pageSize, filters: { text, status, ssoProtocol, ssoEnabled } }) =>
          runRequest(
            { current, pageSize },
            (page) =>
              searchClients({
                ...page,
                conditions: {
                  fuzzyConditions: text ? { text } : {},
                  exactConditions: {
                    statuses: status === undefined ? undefined : [status],
                    ssoProtocols: ssoProtocol ? [ssoProtocol] : undefined,
                    ssoEnabled,
                  },
                },
              }),
            { onError: handleError },
          )
        }
        toolBarRender={() => [
          <Button key="create" type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
            新建应用
          </Button>,
        ]}
      />

      <ClientFormModal
        open={createOpen}
        onOpenChange={setCreateOpen}
        onSuccess={(client) => {
          setCreateOpen(false);
          void navigate(`/clients/${encodeURIComponent(client.clientCode)}/edit?section=basic`);
        }}
      />
    </PageContainer>
  );
}
