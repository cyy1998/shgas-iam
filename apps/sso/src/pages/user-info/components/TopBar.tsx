import { LogoutOutlined } from "@ant-design/icons";
import logo from "@sso/assets/logo.png";
import { APP_TITLE, BRAND_NAME, BRAND_SUBTITLE } from "@sso/constants/config";
import type { AuthConfig, UserInfo } from "@sso/types/api";
import { assignBrowserLocation } from "@sso/utils/navigation";
import { buildLogoutUrl } from "@sso/utils/sso";
import { getQuery } from "@sso/utils/url";
import { Avatar, Dropdown, message } from "antd";

export default function TopBar({ userInfo, authConfig }: { userInfo: UserInfo | null; authConfig: AuthConfig | null }) {
  const handleLogout = () => {
    const client = getQuery("client") ?? "";
    const redirectUrl = getQuery("redirectUrl") ?? "";
    if (!authConfig) {
      message.error("SSO 配置未就绪，请刷新重试");
      return;
    }
    assignBrowserLocation(buildLogoutUrl(authConfig, redirectUrl, client));
  };

  return (
    <div className="topbar">
      <div className="topbar-brand">
        <img className="topbar-logo" src={logo} alt={BRAND_NAME} />
        <div>
          <div className="topbar-title">{APP_TITLE}</div>
          <div className="topbar-subtitle">{BRAND_SUBTITLE}</div>
        </div>
      </div>
      {userInfo && (
        <Dropdown
          menu={{
            items: [
              {
                key: "logout",
                label: (
                  <span className="logout-text">
                    <LogoutOutlined />
                    退出登录
                  </span>
                ),
              },
            ],
            onClick: ({ key }) => {
              if (key === "logout") handleLogout();
            },
          }}
          placement="bottomRight"
        >
          <div className="topbar-user">
            <Avatar
              size={32}
              style={{
                backgroundColor: "#1560d1",
                fontSize: 18,
                flexShrink: 0,
              }}
            >
              {userInfo.profile?.name?.[0] ?? ""}
            </Avatar>
            <span className="topbar-user-name">{userInfo.profile?.name ?? ""}</span>
          </div>
        </Dropdown>
      )}
    </div>
  );
}
