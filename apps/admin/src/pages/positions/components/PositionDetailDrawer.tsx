import StatusTag from "@admin/components/StatusTag";
import CustomAttributeDetails from "@admin/features/custom-attributes/CustomAttributeDetails";
import type { PositionDetailVo } from "@admin/services/position";
import { Descriptions, Drawer } from "antd";

export default function PositionDetailDrawer({
  detail,
  onClose,
}: {
  detail: PositionDetailVo | null;
  onClose: () => void;
}) {
  return (
    <Drawer title="岗位详情" open={detail !== null} onClose={onClose}>
      {detail && (
        <>
          <Descriptions
            column={1}
            items={[
              { key: "code", label: "岗位编码", children: detail.posCode },
              { key: "name", label: "岗位名称", children: detail.posName },
              { key: "description", label: "描述", children: detail.description ?? "—" },
              { key: "status", label: "状态", children: <StatusTag domain="position" status={detail.status} /> },
              { key: "members", label: "雇佣人数", children: detail.memberNumber },
            ]}
          />
          <CustomAttributeDetails
            definitions={detail.customAttributeDefinitions ?? []}
            values={detail.customAttributes ?? {}}
          />
        </>
      )}
    </Drawer>
  );
}
