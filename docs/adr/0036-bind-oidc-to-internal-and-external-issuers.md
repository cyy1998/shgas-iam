---
status: accepted
---

# 以单实例固定 origin 表达 OIDC 与多入口信任

每个 `sso-api` 与 `auth-api` 容器实例通过启动配置显式声明单一入口 origin（`IAM_SSO_API_SSO_ORIGIN`、`IAM_AUTH_API_SSO_ORIGIN`），`sso-api` 规范化拼接 `/oidc` 得到唯一 OIDC issuer，绝不从任意请求 `Host` 动态推导，也不在应用代码内保留内外网分支或入口标签头。需要对外提供多个入口（如内网与公网）时，用同一镜像为每个入口运行独立容器实例，由 APISIX 按 `http_host` 路由到对应上游。多入口实例共享 PostgreSQL、Redis、Client、Secret、签名密钥与稳定 Subject Identifier，但不同 issuer 下的 `(iss, sub)` 仍为独立身份。

## 理由与代价

- **单实例固定归属胜过隐式推导与进程内分支**：网络可达性与协议身份不能依赖未受控请求头推断，入口隔离应下沉到容器拓扑与 APISIX `http_host` 路由，避免在应用进程内维护网络分区分支与自定义入口头信任面。代价是多入口部署须按入口分别运维同镜像实例、APISIX 上游路由、RP 独立接入与逐入口验收，换取应用配置单一以及确定的 issuer、回调与退出归属。共享签名密钥不取消 issuer 校验。
- **内核中立与协议绑定**：`UserSession` / `ClientSession` 不按 issuer 拆分；协议产物绑定自身 issuer，错入口按协议顺序拒绝（Code 兑换中仅 Confidential Client 在消耗原有效 Code 后发现错 issuer 才按 [ADR-0035](0035-unify-user-and-client-session-lifecycles.md#一次消费失败撤销与直接-token-定位) 有界尝试撤销原 `ClientSession`，Public Client 仅消耗当前授权码而不撤销整条会话）。
- **域名 Cookie 隔离**：SSO 内部导航保留相对路径以跟随入口；浏览器 Cookie 按 hostname 隔离（同 host 换端口不构成隔离），不自动同步多域登录与退出状态。配置见[OIDC 入口配置](../releases/authentication-and-session.md#oidc-入口配置)。
