import {
  type AssignmentFilterValues,
  formatOrganizationPath,
  formatOrganizationResponsibilityStatus,
  formatOrganizationResponsibilityType,
  formatReference,
  organizationResponsibilityStatusColors,
} from "@admin/domain/organization-responsibility";
import OrganizationTreeSelector from "@admin/features/organization-selector/OrganizationTreeSelector";
import type { OrganizationResponsibilityAssignmentView } from "@admin/services/organization-responsibility";
import { CloseOutlined, PlusOutlined } from "@ant-design/icons";
import { type ProColumns, ProTable } from "@ant-design/pro-components";
import { OrganizationStatus } from "@iam/contracts-core";
import { Button, Input, Select, Tag } from "antd";
import { useEffect, useState } from "react";
import type { useOrganizationResponsibilityTypes } from "../useOrganizationResponsibilityTypes";
import toolbarStyles from "./OrganizationResponsibilityAssignmentToolbar.module.less";
import type { useOrganizationResponsibilityAssignments } from "./useOrganizationResponsibilityAssignments";

type Props = ReturnType<typeof useOrganizationResponsibilityAssignments>["table"] & {
  fixedTarget: string | undefined;
  typeCatalog: ReturnType<typeof useOrganizationResponsibilityTypes>;
  onCreate?: () => void;
  reloadList: () => Promise<void>;
};

function assignmentColumns(onOpenDetail: (id: number) => void): ProColumns<OrganizationResponsibilityAssignmentView>[] {
  return [
    {
      title: "责任类型",
      key: "type",
      render: (_, row) => formatOrganizationResponsibilityType(row.type),
    },
    {
      title: "状态",
      dataIndex: "status",
      search: false,
      render: (_, row) => (
        <Tag color={organizationResponsibilityStatusColors[row.status] ?? "default"}>
          {formatOrganizationResponsibilityStatus(row.status)}
        </Tag>
      ),
    },
    {
      title: "用户",
      dataIndex: "userText",
      fieldProps: { placeholder: "输入姓名或账号", maxLength: 128 },
      render: (_, row) =>
        formatReference(`${row.holder.user.name}（${row.holder.user.username}）`, row.holder.user.isDelete),
    },
    {
      title: "任职组织路径",
      search: false,
      render: (_, row) => formatOrganizationPath(row.holder.organization.fullPath),
    },
    {
      title: "目标组织路径",
      search: false,
      render: (_, row) => formatOrganizationPath(row.targetOrganization.fullPath),
    },
    {
      title: "岗位",
      search: false,
      render: (_, row) =>
        formatReference(
          `${row.holder.position.posName}（${row.holder.position.posCode}）`,
          row.holder.position.isDelete,
        ),
    },
    {
      title: "操作",
      key: "actions",
      valueType: "option",
      fixed: "right",
      width: 88,
      render: (_, row) => (
        <Button type="link" onClick={() => onOpenDetail(row.id)}>
          详情
        </Button>
      ),
    },
  ];
}

export default function OrganizationResponsibilityAssignmentTable({
  fixedTarget,
  typeCatalog: { types, loading: typesLoading, error: typesError, reload: reloadTypes },
  onCreate,
  reloadList,
  items,
  pagination,
  loading,
  filters,
  changePage,
  updateFilters,
  resetFilters,
  openDetail,
}: Props) {
  const { userText } = filters;
  const [searchText, setSearchText] = useState(userText ?? "");
  useEffect(() => setSearchText(userText ?? ""), [userText]);

  return (
    <ProTable<OrganizationResponsibilityAssignmentView, AssignmentFilterValues>
      className="iam-admin-list"
      defaultSize="small"
      rowKey="id"
      loading={loading}
      columns={assignmentColumns(openDetail)}
      dataSource={items}
      headerTitle={
        <div className={toolbarStyles.toolbar}>
          <div className="iam-admin-filters">
            <Input.Search
              className={toolbarStyles.search}
              aria-label="搜索责任用户"
              placeholder="搜索姓名或账号"
              maxLength={128}
              allowClear
              value={searchText}
              onChange={(event) => setSearchText(event.target.value)}
              onSearch={(userText) => updateFilters({ userText })}
            />
            {!fixedTarget && (
              <fieldset className={toolbarStyles.organization} aria-label="目标组织">
                <OrganizationTreeSelector
                  visibleStatuses={[OrganizationStatus.Enable, OrganizationStatus.Pause, OrganizationStatus.Disable]}
                  selectableStatuses={[OrganizationStatus.Enable, OrganizationStatus.Pause, OrganizationStatus.Disable]}
                  placeholder="全部目标组织"
                  value={filters.targetOrganizationCode}
                  onChange={(targetOrganizationCode) => updateFilters({ targetOrganizationCode })}
                />
              </fieldset>
            )}
            <Select
              className={toolbarStyles.type}
              aria-label="责任类型"
              placeholder="全部责任类型"
              allowClear
              value={filters.typeCode}
              loading={typesLoading}
              options={types.map((type) => ({
                value: type.code,
                label: type.enabled ? type.name : `${type.name}（已停用）`,
              }))}
              onChange={(typeCode) => updateFilters({ typeCode })}
            />
            {typesError && (
              <Button type="link" onClick={() => void reloadTypes()}>
                责任类型加载失败，重试
              </Button>
            )}
            <Select
              className={toolbarStyles.lifecycle}
              aria-label="生命周期"
              value={filters.lifecycle}
              options={[
                { value: "open", label: "进行中" },
                { value: "ended", label: "已结束" },
                { value: "all", label: "全部生命周期" },
              ]}
              onChange={(lifecycle) => updateFilters({ lifecycle })}
            />
            {filters.employmentId && (
              <Tag
                className={toolbarStyles["employment-scope"]}
                closeIcon={<CloseOutlined aria-label="清除任职筛选" />}
                styles={{ close: { padding: 4 } }}
                onClose={() => updateFilters({ employmentId: undefined })}
              >
                已限定任职
              </Tag>
            )}
            {(filters.userText ||
              (!fixedTarget && filters.targetOrganizationCode) ||
              filters.typeCode ||
              filters.employmentId ||
              filters.lifecycle !== "open") && (
              <Button
                type="text"
                onClick={() => {
                  setSearchText("");
                  resetFilters();
                }}
              >
                清除筛选
              </Button>
            )}
          </div>
        </div>
      }
      search={false}
      options={{ reload: () => void reloadList() }}
      scroll={{ x: 1200 }}
      pagination={{
        ...pagination,
        showSizeChanger: true,
        pageSizeOptions: [10, 20, 50, 100],
        onChange: changePage,
      }}
      toolBarRender={() =>
        onCreate
          ? [
              <Button key="create" type="primary" icon={<PlusOutlined aria-hidden />} onClick={onCreate}>
                新建责任任命
              </Button>,
            ]
          : []
      }
      locale={{ emptyText: "无符合条件的责任任命" }}
    />
  );
}
