# 接入通用约定

面向 IAM 管理员与第三方接入方。接口字段、枚举、分页与错误响应以目标版本的 OpenAPI 为准。Scalar 与 OpenAPI JSON 仅在开发或受控非生产环境启用，生产环境关闭。以下 OpenAPI JSON 路径相对于对应服务。管理后台经 `/api/iam/rpc/*` 使用 Admin tRPC 契约，该入口供管理页面调用。

- Auth API：`/auth/doc`、`/sso/doc`
- SSO API：`/sso/doc`、`/oidc/doc`
- Integration API：`/doc`

## 应用与凭据

接入前向管理员确认目标环境、IAM 入口（内网或公网）与 `clientCode`。启用单点登录前登记回调地址与披露范围。密钥仅存于调用方服务端，日志对 Token、Code 与 Secret 脱敏。

- OIDC Confidential Client 和所有 Custom SSO 的 Code 兑换均使用 **SSO Secret**。OIDC Public Client 仅传 `client_id` 且始终强制 PKCE S256；Confidential Client 支持 `client_secret_basic`（默认）或 `client_secret_post`，默认强制 PKCE S256 且可按客户端关闭 `pkceRequired`；Custom SSO 支持请求级可选 PKCE S256。
- **Internal API Secret（通用应用密钥）**：搜索、委托、网关配置发布与 OA 可信登录签名使用。搜索与委托经 APISIX 访问 `/api/iam/internal/*` 并在请求头传 `apikey`（目标 Client 须启用且未删除）；网关配置发往 Gateway 服务且 `scope` 应用名须匹配认证 Client，认证同样使用 `apikey` 请求头。

## 单点登录的共同处理

- 统一登录页调用 `POST /auth/login/password` 或 `POST /auth/login/mobile`。OIDC 在 JSON 请求体中附带当前页面的 `oidcReturn`，浏览器发送 `oidc_interaction_binding` Cookie。Custom SSO 使用 `ssoReturn` 和 `custom_sso_continuation` Cookie。一次请求只能携带一种句柄。若同时传入 `protocol`，其值须与句柄对应。无续接时省略协议和句柄字段。根会话 ID 由服务端确定。
- 企微扫码由原桌面浏览器领取结果，`protocol=oidc` 搭配 `oidcReturn`，`protocol=custom_sso` 搭配 `ssoReturn`。OA 和微信可信登录专用的 `resumeHandle` 不能用作登录页续接句柄。
- 浏览器通过 HttpOnly 的 `global_session` Cookie 续接根会话。成功响应的 `data` 只有 `nextStep`。`continue` 表示继续原授权，`suggest_mobile_binding` 仅出现在未绑定手机号的密码登录中，用户绑定或跳过后继续原授权。
- Code 仅可兑换一次。失败或结果未知时弃用旧 Code，修正原因后从应用重新发起授权。若响应含 `Retry-After`，先等待指定时间。
- 披露任职与组织责任时，组织结构含 `code`/`name`/`type`/`path`（路径含自身与祖先，`level` 从根 `1` 起算，`distanceToTarget` 从自身 `0` 起算），岗位含 `code`/`name`；无可见角色的有效任职返回 `roles: []`。
- IAM 退出后，业务应用须自行清理本地会话、Cookie、离线 ID Token 与本地资料副本。
