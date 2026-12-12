# 应用接入

决策见 [ADR-0063](../adr/0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md)、[ADR-0032](../adr/0032-consume-published-subject-facts-for-authorization.md)、[ADR-0036](../adr/0036-bind-oidc-to-internal-and-external-issuers.md)、[ADR-0064](../adr/0064-unify-custom-sso-callbacks-with-gateway-plugin.md)、[ADR-0044](../adr/0044-publish-gateway-configurations-through-a-stateless-api.md) 与 [ADR-0051](../adr/0051-enforce-admission-before-issuing-application-login-grants.md)。

## 应用配置

应用登录协议（OIDC / Custom SSO）、回调、披露范围与凭据由完整管理员维护（HR 无权）。编辑配置、启停 SSO、切换协议与轮换凭据均无需先进入维护状态，也不自动撤销既有会话；在途请求沿用已获取的快照。

OIDC Confidential Client 的 `tokenEndpointAuthMethod` 默认为 `client_secret_basic`，也可配置 `client_secret_post`。`pkceRequired` 默认为 `true`，Confidential Client 可显式关闭。Public Client 使用 `none` 并始终要求 S256 PKCE，可登记反向域名私有 Scheme，并为 RFC 8252 环回授权回调使用动态端口。登记与匹配规则见 [OIDC 接入指南](../guides/oidc.md#redirect响应模式与准入错误)。

### 查看和轮换凭据

SSO Secret 仅通过受权专用接口在独立审计提交确认后返回原文，前端仅存内存、刷新清除，响应丢失可重读而无需再轮换。SSO Secret 与 Internal API Secret 职责独立，均不得交付浏览器。

### 删除应用

任何未删除的所属角色（含暂停或停用）或未结束的应用委托均阻止删除应用。删除提交后尽力清理关联应用会话，重复删除已软删除的应用会再次尝试清理。结果未知时先核对当前状态。

### 配置与凭据生效

配置或凭据写入提交后，服务端尽力删除对应 Client 缓存。删除失败或在途读取回填旧值时，旧配置或凭据可能继续被接受，直到该条目的默认 30 秒 TTL 到期。参见 [Client Snapshot](../../apps/iam-backend/src/identity/client-snapshot/README.md)。

### 应用准入

每个业务应用有默认关闭的准入策略（IAM 管理后台沿用管理授权）；关闭保留条件，开启须非空合法表达式。

- **仅作用于新授权**：在签发新登录授权前按合法已发布 User Document 与目标应用的有效 Client Role / Global Role 判定（独立于披露配置），空值原子比较为假、外层 `not` 可为真。已签发 Code、Token 及既有会话继续适用原授权，刷新时仍核验当前应用状态、账号访问许可和会话有效性。
- **拒绝与暂态结果**。明确不匹配时，交互式 Custom SSO 跳至 IAM 无权限页，`prompt=none` 则重定向至已校验的 `redirectUrl`，附带 `error=access_denied` 并回传请求中的 `state`（如有）。交互式 OIDC 返回 `access_denied` 及 `error_uri`，静默 OIDC（`prompt=none`）仅返回协议错误。文档暂不可得或无法可靠判断时返回可重试错误。审计与运行日志均省略条件值与用户属性。

## OIDC、Custom SSO 与企微扫码续接

- **入口隔离**。多入口部署通过独立配置的 SSO API 实例提供各自的 OIDC issuer。接入方须固定入口。OA 与微信可信登录的源应用和目标应用可不同。
- **协议重认证**。OIDC 与 Custom SSO 在 `prompt=login` 或 `max_age` 要求更新认证时展示登录表单。OIDC 的 `id_token_hint` 与当前主体不一致时也要求登录。静默请求 `prompt=none` 需要登录时返回 `login_required`，Custom SSO 将错误直接送达 `redirectUrl`。会话更新规则见[登录与应用会话](login-and-session.md#登录与应用会话)。
- **一次消费与失败补偿**。OIDC 和 Custom SSO 的 Code 均只消费一次。重放时 IAM 尝试撤销该 Code 签发的 Token 及其 Refresh Token 族。只有兑换失败后 Token 补偿结果未知时，IAM 才尝试撤销原 `ClientSession`。Code 已消费或结果未知时，返回应用重新授权。见 [ADR-0035](../adr/0035-unify-user-and-client-session-lifecycles.md#一次消费失败撤销与直接-token-定位)。
- **Custom SSO 回调与兑换**。IAM 从 Client 的 `callbackEndpoints` 选择并绑定回调地址。应用后端或 APISIX 的 `iam-sso-callback` 插件接收 Code，再使用 SSO Secret 调用 `POST /sso/token`。网关插件把会话 Cookie 写入回调所在域，并支持按需发布 `mode: login`（S256 PKCE）和 `mode: refresh`（在线刷新）路由。
- **登录续接**。需要登录时，Custom SSO 将原授权参数保存在服务端，并通过 `/portal/login?ssoReturn=…` 交付一个续接句柄。登录后浏览器访问 `GET /sso/resume?ssoReturn=…` 完成原授权。OIDC 使用 `oidcReturn` 和 `GET /oidc/resume`。
- **企微扫码续接**。桌面浏览器经同源 `GET /api/iam/auth/capabilities` 确认扫码已启用，再访问 Auth API 的 `/api/iam/auth/wechat-qr*`。桌面请求的续接参数为 `protocol=custom_sso&ssoReturn=…` 或 `protocol=oidc&oidcReturn=…`。SSO API 将配套的 `custom_sso_continuation` 和 `oidc_interaction_binding` Cookie 设为 `Path=/`，浏览器可将 Cookie 发给同源 Auth API。手机访问公网 HTTPS 的 `/sso/wechat-qr/mobile/*`，该入口可与桌面入口共用实例或独立部署。
- **扫码结果交付**。只有绑定浏览器可领取一次扫码结果。OIDC 完成证明绑定本次扫码认证的根会话，续接期限保持原值。交付完成证明前发生错误时，服务端尝试撤销为本次扫码新建且尚未交付的根会话，已提交的企微绑定仍保留。

## 在线 Refresh Token

OIDC 与 Custom SSO 的 Client 默认关闭刷新。管理员可按 Client 设置 `refreshToken.enabled: true`，并可分别配置访问凭据和 Refresh Token 的 TTL。在线刷新同时受 IAM 根会话与应用会话期限约束。IAM 退出后，后续刷新立即失败。

每次刷新轮换 Refresh Token。同参重试可在短宽限期内取得同一份由 AEAD 认证加密保护的响应，默认窗口为 5 秒。后继令牌一经使用，上一代的宽限立即结束。检测到已消费令牌的重放时，IAM 会撤销其令牌族、当前访问凭据及最近记录的 64 个仍有效的历史访问凭据。请求方式见 [OIDC 刷新](../guides/oidc.md#在线刷新)和 [Custom SSO 刷新](../guides/custom-sso.md#在线刷新)。

## 用户信息共享

- **OIDC UserInfo**。`/oidc/me` 从当前已发布 Subject Facts 按已签发 Access Token 的 `scope` 披露资料。Client 的 `allowedScopes` 在新授权和刷新时生效。仅有 `openid` 时返回 `{ sub }`。`iam:custom_attributes` 由 `profile` 控制。授权请求中的未知或未配置的非 `openid` scope 会被忽略。ID Token 的内容在签发时固定。
- **Custom SSO 在线披露**。按 Client 当前披露配置从已发布 Subject Facts 裁剪，旧有效 Token 亦可读取新增披露字段与已发布自定义属性。两种协议均先展开组合角色，再按归属披露。
- **资料发布与账号访问**。资料、角色与自定义属性经后台异步发布。重建长期失败时，旧合法数据仍可能交付。账号操作许可独立检查账号状态与会话访问版本，账号事实缓存默认 15 秒。必要资料暂不可得时整次交付失败。接入方负责刷新与清理本地资料副本。

## 退出责任

IAM 退出终止 IAM 侧登录关系与在线访问。接入方如何清理本地状态见[单点登录的共同处理](../guides/shared-conventions.md#单点登录的共同处理)。

OIDC RP-Initiated Logout 可用 `client_id` 校验已登记的 `post_logout_redirect_uri`。使用 `id_token_hint` 时，当前根会话的主体须与 hint 一致。用户取消时跳转 `/oidc/session/end/cancelled` 并保留会话。无有效根会话时，校验退出请求后直接返回 `303`。见 [OIDC 退出确认与取消](../guides/oidc.md#退出确认与取消)。

## 网关配置发布

启用的未删除应用凭 Internal API Secret 校验、预览与发布本 scope 配置。校验与预览只读。正式发布仅在显式开启 `prune` 时删除本 scope 下的 `repo-manifest` 资源，待删 Consumer 有独立子凭据时在写入前拒绝。发布与补偿期间可能短暂混用新旧配置。实例阻断与结果未知的处理见[网关发布恢复](../releases/apisix-gateway-release.md#失败与恢复)。
