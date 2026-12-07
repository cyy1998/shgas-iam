import { useAdminSession } from "@admin/admin-session";
import { logout } from "@admin/utils/auth";
import { Button, Result } from "antd";
import { useNavigate } from "react-router";

export default function NoPermission() {
  const { capabilities } = useAdminSession();
  const navigate = useNavigate();
  const canReturnHome = Boolean(capabilities?.visibleModules.length);

  return (
    <Result
      status="403"
      title="无访问权限"
      subTitle={canReturnHome ? "当前页面无权访问或不存在" : "您的账号没有访问管理后台的权限，请联系管理员或切换账号。"}
      extra={
        <>
          {canReturnHome && (
            <Button type="primary" onClick={() => void navigate("/", { replace: true })}>
              返回首页
            </Button>
          )}
          <Button type={canReturnHome ? "default" : "primary"} onClick={logout}>
            退出登录
          </Button>
        </>
      }
    />
  );
}
