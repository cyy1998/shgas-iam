import { delegationBusinessStates } from "@admin/domain/delegation";
import { useAccess } from "@admin/hooks/useAccess";
import { FilterOutlined, PlusOutlined, ReloadOutlined } from "@ant-design/icons";
import { PageContainer } from "@ant-design/pro-components";
import { Alert, Button, Card, DatePicker, Form, Select, Space, Tooltip } from "antd";
import { useState } from "react";
import { DelegationFormModal } from "./components/DelegationFormModal";
import DelegationObjectSelect from "./components/DelegationObjectSelect";
import { DelegationsTable } from "./components/DelegationsTable";
import styles from "./DelegationsPage.module.less";
import { type DelegationFilters, useDelegationsController } from "./hooks/useDelegationsController";

export default function DelegationsPage() {
  const access = useAccess();
  const [filterForm] = Form.useForm<DelegationFilters>();
  const [moreFiltersOpen, setMoreFiltersOpen] = useState(false);
  const filterValues = Form.useWatch((values: DelegationFilters) => values, { form: filterForm, preserve: true }) ?? {};
  const moreFilterCount = [filterValues.orgCode, filterValues.startTime, filterValues.endTime].filter(Boolean).length;
  const hasFilters = Object.values(filterValues).some((value) => value !== undefined && value !== null && value !== "");
  const {
    rows,
    observedAt,
    loading,
    saving,
    warning,
    error,
    load,
    refresh,
    dismissWarning,
    changeStatus,
    openEditor,
    editor,
  } = useDelegationsController(filterForm);

  return (
    <PageContainer title={false} breadcrumbRender={false}>
      <Space orientation="vertical" style={{ width: "100%" }} size="middle">
        {saving && !editor.open && <span role="status">正在保存委托，请稍候。</span>}
        {warning && <Alert title={warning} type="warning" showIcon closable onClose={dismissWarning} />}
        {error && <Alert title={error} type="error" showIcon action={<Button onClick={refresh}>重试查询</Button>} />}
        <Card className={styles.surface} styles={{ body: { padding: 16 } }}>
          <Form
            className={styles.filters}
            name="delegation-filter"
            form={filterForm}
            onValuesChange={() => void load()}
          >
            <div className={styles.toolbar}>
              <div className={styles["primary-filters"]}>
                <Form.Item name="delegator">
                  <DelegationObjectSelect
                    kind="user"
                    purpose="filter"
                    aria-label="委托人筛选"
                    placeholder="全部委托人"
                  />
                </Form.Item>
                <Form.Item name="delegatee">
                  <DelegationObjectSelect
                    kind="user"
                    purpose="filter"
                    aria-label="受托人筛选"
                    placeholder="全部受托人"
                  />
                </Form.Item>
                <Form.Item name="clientId">
                  <DelegationObjectSelect kind="client" purpose="filter" aria-label="应用筛选" placeholder="全部应用" />
                </Form.Item>
                <Form.Item name="businessState" className={styles["state-filter"]}>
                  <Select aria-label="委托状态" options={delegationBusinessStates} allowClear placeholder="全部状态" />
                </Form.Item>
                <Button
                  type="text"
                  icon={<FilterOutlined aria-hidden />}
                  aria-expanded={moreFiltersOpen}
                  onClick={() => setMoreFiltersOpen((current) => !current)}
                >
                  更多筛选{moreFilterCount ? `（${moreFilterCount}）` : ""}
                </Button>
                {hasFilters && (
                  <Button
                    type="text"
                    onClick={() => {
                      filterForm.resetFields();
                      void load();
                    }}
                  >
                    清除筛选
                  </Button>
                )}
              </div>
              <Space size={8} className={styles.actions}>
                {access.canCreateDelegation && (
                  <Button
                    type="primary"
                    icon={<PlusOutlined aria-hidden />}
                    disabled={saving}
                    onClick={() => openEditor()}
                  >
                    新建委托
                  </Button>
                )}
                <Tooltip title="刷新">
                  <Button type="text" aria-label="刷新" icon={<ReloadOutlined aria-hidden />} onClick={refresh} />
                </Tooltip>
              </Space>
            </div>
            <div className={styles["more-filters"]} style={moreFiltersOpen ? undefined : { display: "none" }}>
              <Form.Item name="orgCode">
                <DelegationObjectSelect
                  kind="organization"
                  purpose="filter"
                  aria-label="组织筛选"
                  placeholder="全部组织"
                />
              </Form.Item>
              <Form.Item name="startTime">
                <DatePicker
                  aria-label="期间起点"
                  showTime={{ format: "HH:mm" }}
                  format="YYYY-MM-DD HH:mm"
                  placeholder="期间起点"
                />
              </Form.Item>
              <Form.Item name="endTime">
                <DatePicker
                  aria-label="期间终点"
                  showTime={{ format: "HH:mm" }}
                  format="YYYY-MM-DD HH:mm"
                  placeholder="期间终点"
                />
              </Form.Item>
            </div>
          </Form>
          <DelegationsTable
            rows={rows}
            observedAt={observedAt}
            loading={loading}
            saving={saving}
            onEdit={openEditor}
            onChangeStatus={changeStatus}
          />
        </Card>
      </Space>
      <DelegationFormModal {...editor} />
    </PageContainer>
  );
}
