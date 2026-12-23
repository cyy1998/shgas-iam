import StatusTag from "@admin/components/StatusTag";
import type { AdminAccess } from "@admin/domain/access";
import type { PositionVo } from "@admin/services/position";
import type { ProColumns } from "@ant-design/pro-components";
import { getPositionStatusOptions } from "@iam/contracts-core";
import { Button, Dropdown } from "antd";
import type { usePositionsController } from "./usePositionsController";

export function createPositionColumns(
  access: Pick<AdminAccess, "canEditPosition" | "canChangePositionStatus" | "canDeletePosition">,
  {
    isOpening,
    openPosition,
    isChangingStatus,
    onStatusChange,
    onDelete,
  }: ReturnType<typeof usePositionsController>["rowActions"],
): ProColumns<PositionVo>[] {
  return [
    { title: "岗位编码", dataIndex: "posCode", width: 150 },
    { title: "岗位名称", dataIndex: "posName", width: 180 },
    { title: "描述", dataIndex: "description", ellipsis: true },
    {
      title: "状态",
      dataIndex: "status",
      width: 80,
      render: (_, row) => <StatusTag domain="position" status={row.status} />,
    },
    { title: "雇佣人数", dataIndex: "memberNumber", width: 90, align: "right" },
    {
      title: "操作",
      fixed: "right",
      valueType: "option",
      width: 200,
      render: (_, row) =>
        [
          <Button
            key="details"
            type="link"
            size="small"
            style={{ paddingInline: 0 }}
            loading={isOpening(row.posCode, "details")}
            onClick={() => openPosition(row.posCode, "details")}
          >
            详情
          </Button>,
          access.canEditPosition && (
            <Button
              key="edit"
              type="link"
              size="small"
              style={{ paddingInline: 0 }}
              loading={isOpening(row.posCode, "edit")}
              onClick={() => openPosition(row.posCode, "edit")}
            >
              编辑
            </Button>
          ),
          access.canChangePositionStatus && (
            <Dropdown
              key="status"
              disabled={isChangingStatus(row.posCode)}
              menu={{
                items: getPositionStatusOptions()
                  .filter((o) => o.value !== row.status)
                  .map((o) => ({
                    key: String(o.value),
                    label: `切为「${o.label}」`,
                    onClick: () => onStatusChange(row, o.value),
                  })),
              }}
            >
              <Button
                type="link"
                size="small"
                style={{ paddingInline: 0 }}
                loading={isChangingStatus(row.posCode)}
                title={isChangingStatus(row.posCode) ? "正在更新岗位状态" : undefined}
                disabled={isChangingStatus(row.posCode)}
              >
                状态
              </Button>
            </Dropdown>
          ),
          access.canDeletePosition && (
            <Button
              key="delete"
              type="link"
              size="small"
              danger
              style={{ paddingInline: 0 }}
              onClick={() => onDelete(row)}
            >
              删除
            </Button>
          ),
        ].filter(Boolean),
    },
  ];
}
