import CustomAttributeDefinitionsDrawer from "@admin/features/custom-attributes/CustomAttributeDefinitionsDrawer";
import DeletionModal from "@admin/features/directory-deletion/DeletionModal";
import { useAccess } from "@admin/hooks/useAccess";
import type { PositionVo } from "@admin/services/position";
import { PlusOutlined } from "@ant-design/icons";
import { PageContainer, ProTable } from "@ant-design/pro-components";
import { Alert, Button, Empty, Input } from "antd";
import { useState } from "react";
import PositionDetailDrawer from "./components/PositionDetailDrawer";
import PositionFormModal from "./components/PositionFormModal";
import { createPositionColumns } from "./position-columns";
import { usePositionsController } from "./usePositionsController";

export default function PositionsPage() {
  const access = useAccess();
  const {
    actionRef,
    filterRequest,
    applyFilters,
    requestPositions,
    loadError,
    reload,
    detail,
    closeDetail,
    openCreate,
    form,
    deleting,
    closeDeletion,
    rowActions,
  } = usePositionsController();
  const [attributeDefinitionsOpen, setAttributeDefinitionsOpen] = useState(false);
  const [searchText, setSearchText] = useState("");

  return (
    <PageContainer title={false} breadcrumbRender={false}>
      {loadError && (
        <Alert
          type="error"
          showIcon
          title="岗位列表加载失败"
          description={loadError}
          action={<Button onClick={reload}>重试</Button>}
        />
      )}
      <ProTable<PositionVo, typeof filterRequest>
        className="iam-admin-list"
        defaultSize="small"
        actionRef={actionRef}
        rowKey="posCode"
        columns={createPositionColumns(access, rowActions)}
        search={false}
        params={filterRequest}
        headerTitle={
          <div className="iam-admin-filters">
            <Input.Search
              className="iam-admin-search"
              aria-label="搜索岗位"
              placeholder="搜索岗位编码或名称"
              allowClear
              value={searchText}
              onChange={(event) => {
                setSearchText(event.target.value);
                if (!event.target.value) applyFilters({});
              }}
              onSearch={(value) => {
                const text = value.trim();
                applyFilters(text ? { text } : {});
              }}
            />
          </div>
        }
        scroll={{ x: 760 }}
        pagination={{ defaultPageSize: 20, hideOnSinglePage: true, showSizeChanger: true }}
        locale={{
          emptyText: (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={loadError ? "暂时无法显示岗位" : "暂无岗位"} />
          ),
        }}
        request={requestPositions}
        toolBarRender={() =>
          [
            access.canEditPosition && (
              <Button key="custom-attributes" onClick={() => setAttributeDefinitionsOpen(true)}>
                自定义属性
              </Button>
            ),
            access.canCreatePosition && (
              <Button key="create" type="primary" icon={<PlusOutlined aria-hidden />} onClick={openCreate}>
                新建岗位
              </Button>
            ),
          ].filter(Boolean)
        }
      />
      {access.canEditPosition && (
        <CustomAttributeDefinitionsDrawer
          entityType="position"
          open={attributeDefinitionsOpen}
          onClose={() => setAttributeDefinitionsOpen(false)}
        />
      )}
      {deleting && (
        <DeletionModal
          target={deleting}
          onClose={closeDeletion}
          onInvalidated={() => {
            if (detail?.id === deleting.id) closeDetail();
            return reload();
          }}
        />
      )}
      <PositionDetailDrawer detail={detail} onClose={closeDetail} />
      <PositionFormModal
        key={form.initialValues ? `edit:${form.initialValues.posCode}` : "create"}
        canManageCustomAttributes={access.canEditPosition}
        {...form}
        onSuccess={reload}
      />
    </PageContainer>
  );
}
