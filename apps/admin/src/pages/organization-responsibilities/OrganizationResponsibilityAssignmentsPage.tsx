import { parseAssignmentState, serializeAssignmentState } from "@admin/domain/organization-responsibility";
import OrganizationResponsibilityAssignmentModule from "@admin/features/organization-responsibility/OrganizationResponsibilityAssignmentModule";
import { PageContainer } from "@ant-design/pro-components";
import { Alert } from "antd";
import { useLocation, useNavigate } from "react-router";

export default function OrganizationResponsibilityAssignmentsPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const state = parseAssignmentState(location.search);

  return (
    <PageContainer title={false} breadcrumbRender={false}>
      {state === null ? (
        <Alert type="error" showIcon message="责任任命链接参数无效" description="请检查筛选条件或详情链接。" />
      ) : (
        <OrganizationResponsibilityAssignmentModule
          host={{
            kind: "global",
            state,
            onStateChange: (nextState) => {
              void navigate(serializeAssignmentState(nextState), { replace: true });
            },
          }}
        />
      )}
    </PageContainer>
  );
}
