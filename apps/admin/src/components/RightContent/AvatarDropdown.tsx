import { logout } from "@admin/utils/auth";
import { LogoutOutlined, UserOutlined } from "@ant-design/icons";
import { Dropdown } from "antd";
import type { ReactElement } from "react";

export default function AvatarDropdown({ children }: { children: ReactElement }) {
  return (
    <Dropdown
      menu={{
        items: [
          {
            key: "profile",
            icon: <UserOutlined />,
            label: <a href="/portal/userInfo">个人信息</a>,
          },
          { key: "logout", icon: <LogoutOutlined />, label: "退出登录" },
        ],
        onClick: ({ key, domEvent }) => {
          if (key === "logout") logout();
          if (key === "profile" && !(domEvent.target instanceof Element && domEvent.target.closest("a"))) {
            window.location.assign("/portal/userInfo");
          }
        },
      }}
    >
      {children}
    </Dropdown>
  );
}
