import brandLogo from "@admin/assets/logo.png";
import { APP_TITLE, BRAND_NAME } from "@admin/constants/config";
import { HR_MANUAL_PATH } from "@admin/domain/route-registry";
import { useAccess } from "@admin/hooks/useAccess";
import { QuestionCircleOutlined } from "@ant-design/icons";
import { ProLayout } from "@ant-design/pro-components";
import { theme } from "antd";
import { isValidElement, useMemo } from "react";
import { Link, Outlet, useLocation, useNavigate } from "react-router";
import { buildAdminMenu } from "../navigation";
import { useAdminSession } from "../session";
import AvatarDropdown from "./AvatarDropdown";

function Brand() {
  return (
    <div className="iam-admin-brand">
      <img alt={BRAND_NAME} className="iam-admin-brand-logo" src={brandLogo} />
      <div className="iam-admin-brand-title">
        <span>{BRAND_NAME}</span>
        <span>控制台</span>
      </div>
    </div>
  );
}

export default function AdminLayout() {
  const { token } = theme.useToken();
  const location = useLocation();
  const navigate = useNavigate();
  const access = useAccess();
  const { currentUser } = useAdminSession();
  const username = currentUser?.username ?? "";
  const name = currentUser?.name || username;
  const displayName = username && name ? `${name}(${username})` : username;
  const route = useMemo(() => ({ path: "/", routes: buildAdminMenu(access) }), [access]);

  return (
    <ProLayout
      route={route}
      location={location}
      title={APP_TITLE}
      logo={false}
      layout="mix"
      navTheme="light"
      splitMenus={false}
      siderWidth={256}
      fixSiderbar
      fixedHeader
      token={{
        bgLayout: token.colorBgLayout,
        header: {
          heightLayoutHeader: 64,
          colorBgHeader: token.colorBgContainer,
          colorBgScrollHeader: token.colorBgContainer,
          colorHeaderTitle: token.colorText,
          colorTextRightActionsItem: token.colorTextSecondary,
          colorBgRightActionsItemHover: token.colorPrimaryBg,
        },
        sider: {
          colorMenuBackground: token.colorBgContainer,
          colorTextCollapsedButton: token.colorTextSecondary,
          colorTextCollapsedButtonHover: token.colorPrimaryHover,
          colorTextMenu: token.colorTextSecondary,
          colorTextMenuItemHover: token.colorPrimaryHover,
          colorTextMenuSelected: token.colorPrimary,
          colorTextSubMenuSelected: token.colorPrimary,
          colorBgMenuItemSelected: token.controlItemBgActive,
          colorBgMenuItemHover: token.controlItemBgActiveHover,
          colorBgMenuItemActive: token.controlItemBgActiveHover,
        },
      }}
      headerTitleRender={() => <Brand />}
      menuHeaderRender={(_logo, _title, props) => (props?.isMobile === false ? null : <Brand />)}
      menu={{ locale: false }}
      onMenuHeaderClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        void navigate("/");
      }}
      menuItemRender={(item, dom) =>
        item.path && !item.children && item.path !== location.pathname ? <Link to={item.path}>{dom}</Link> : dom
      }
      itemRender={(item, _params, items) => {
        const label = item.title ?? item.breadcrumbName;
        return item.path && item.path !== items.at(-1)?.path ? (
          <Link to={item.path}>{label}</Link>
        ) : (
          <span>{label}</span>
        );
      }}
      actionsRender={() =>
        currentUser
          ? [
              <Link to={HR_MANUAL_PATH} key="help" className="iam-admin-help-link">
                <QuestionCircleOutlined aria-hidden />
                <span>使用帮助</span>
              </Link>,
            ]
          : []
      }
      avatarProps={{
        size: 32,
        style: { fontSize: 18 },
        title: displayName,
        children: name[0] ?? "",
        className: "iam-admin-user-avatar",
        render: (_, dom) => (isValidElement(dom) ? <AvatarDropdown>{dom}</AvatarDropdown> : dom),
      }}
    >
      <Outlet />
    </ProLayout>
  );
}
