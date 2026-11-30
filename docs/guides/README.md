# 使用与接入指南

面向 IAM 管理员与第三方接入方。接口字段、枚举、分页与错误响应以各服务的公开 Scalar / OpenAPI 文档为准：

- Auth API：`/auth/doc`、`/sso/doc`
- SSO API：`/oidc/doc`
- Integration API：`/doc`
- Admin API：`/admin/doc`

## 入口导航

| 角色 / 任务                                     | 指南                                 |
| ----------------------------------------------- | ------------------------------------ |
| 管理后台凭据轮换、高影响操作与失败升级          | [管理后台操作](admin.md)             |
| 接入标准 OIDC 登录、UserInfo 与退出             | [OIDC 接入指南](oidc.md)             |
| 接入 Custom SSO（业务/托管回调）或 OA、微信登录 | [Custom SSO 接入指南](custom-sso.md) |
| 目录搜索（Filter DSL）、精确详情与委托解析/管理 | [Internal API 接入](internal-api.md) |
| 校验、预览与发布本应用 APISIX 网关配置          | [网关配置接入](gateway.md)           |

## 应用与凭据

接入前先向管理员确认目标环境、IAM 入口（内网/公网）与应用 `clientCode`；启用单点登录须提前登记回调地址与披露范围。所有密钥仅存于调用方服务端，日志对 Token、Code 与 Secret 脱敏：

- **SSO Secret**：OIDC Confidential 与 Custom SSO 业务兑换使用（OIDC 两类客户端均须 PKCE S256；Public 仅传 `client_id`）。
- **Internal API Secret（通用应用密钥）**：搜索、委托、网关配置发布与 OA 可信登录签名使用。搜索与委托经 APISIX 访问 `/api/iam/internal/*` 并在请求头传 `apikey`（目标 Client 须启用且未删除）；网关配置发往 Gateway 服务且 `scope` 应用名须匹配认证 Client。

## 单点登录的共同处理

- **一次性 Code 兑换**：Code 仅可兑换一次；失败或结果未知时弃用旧 Code，修正原因并按 `Retry-After` 等待后从应用重新发起授权。
- **共用组织与角色结构**：披露任职与组织责任时，组织结构含 `code`/`name`/`type`/`path`（路径含自身与祖先，`level` 从根 `1` 起算，`distanceToTarget` 从自身 `0` 起算），岗位含 `code`/`name`；无可见角色的有效任职保留空角色数组。
- **退出责任**：IAM 退出后，业务应用须自行清理本地会话、Cookie、离线 ID Token 与本地资料副本。

部署、密钥维护与数据恢复见[运维操作入口](../releases/README.md)。
