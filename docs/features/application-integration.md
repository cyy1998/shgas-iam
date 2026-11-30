# 应用接入

决策见 [ADR-0021](../adr/0021-bind-protocol-runtime-cache-consistency-to-snapshot-acquisition.md)、[ADR-0032](../adr/0032-consume-published-subject-facts-for-authorization.md)、[ADR-0036](../adr/0036-bind-oidc-to-internal-and-external-issuers.md)、[ADR-0038](../adr/0038-derive-managed-sso-callback-from-redirect-origin.md)、[ADR-0044](../adr/0044-publish-gateway-configurations-through-a-stateless-api.md) 与 [ADR-0051](../adr/0051-enforce-admission-before-issuing-application-login-grants.md)。

## 应用配置

应用登录协议（OIDC / Custom SSO）、回调、披露范围与凭据由完整管理员维护（HR 无权）。编辑配置、启停 SSO、切换协议与轮换凭据均无需先进入维护状态，也不自动撤销既有会话；在途请求沿用已获取的快照。

### 查看和轮换凭据

SSO Secret 仅通过受权专用接口在独立审计提交确认后返回原文，前端仅存内存、刷新清除，响应丢失可重读而无需再轮换。SSO Secret 与 Internal API Secret 职责独立，均不得交付浏览器。

### 删除应用

任何未删除的所属角色（含暂停/停用）或未结束的应用委托均阻止删除应用（已删除角色与已结束委托历史不阻断）。删除提交后尝试清理关联应用会话，未完成可重试；结果未知先核对当前状态。

### 配置保存后的异常

配置已提交但缓存传播失败时，旧配置或旧凭据仍可能被接受；前端保留修复提示，刷新详情或重读凭据不能完成同步修复，须按[Snapshot 修复](../releases/authentication-and-session.md#client-snapshot-修复)处理，切勿重复保存或轮换。

### 应用准入

每个业务应用有默认关闭的准入策略（IAM 管理后台沿用管理授权）；关闭保留条件，开启须非空合法表达式。

- **仅作用于新授权**：在签发新登录授权前按合法已发布 User Document 与目标应用的有效 Client Role / Global Role 判定（独立于披露配置），空值原子比较为假、外层 `not` 可为真。**已签发 Code、Token 及既有会话不受策略调整影响。**
- **拒绝与暂态结果**：明确不匹配时，Custom SSO 跳至 IAM 无权限页，交互式 OIDC 返回 `access_denied` 及 `error_uri`，静默 OIDC（`prompt=none`）仅返回协议错误；文档暂不可得或无法可靠判断时返回可重试错误。审计与运行日志均省略条件值与用户属性。

## 单点登录

- **入口与重认证边界**：内外网入口可能对应不同 OIDC issuer，接入方须固定入口不可混用。已有有效 `UserSession` 时不支持再次弹出认证表单，要求新鲜认证的 OIDC 请求返回 `login_required`。OA/微信可信登录的源应用与目标应用可不同。
- **一次消费与失败撤销**：Code 仅消费一次，失败或结果未知均不恢复、须返回应用重发授权；OIDC 与 Custom SSO 业务兑换在完成适用认证并定位原 `ClientSession` 后失败（含遇到 Maintenance），会有界尝试撤销该 `ClientSession`；Custom SSO 托管回调保留共享 `ClientSession`。具体协议参数见 [Custom SSO 指南](../guides/custom-sso.md) 与 [OIDC 指南](../guides/oidc.md)。

## 用户信息共享

- **动态 UserInfo vs 不可变 ID Token**：OIDC UserInfo 与 Custom SSO 在线交付按 Client **当前披露配置**从已发布 Subject Facts 裁剪（先展开组合角色再按归属披露，旧有效 Token 亦可读取新增披露字段与已发布自定义属性）；**已签发的离线 ID Token 内容永久固定**，不随配置或资料修改重写。
- **异步时效与独立屏障**：资料、角色与自定义属性经后台异步发布，无固定撤权传播上限，重建失败时旧合法数据仍可能被使用；账号停用/删除由实时 Subject Access Barrier 独立拦截。必要资料暂不可得时整次交付失败（不隐藏缺失字段）；接入方自行负责刷新与清理本地资料副本。

## 退出责任

IAM 退出仅终止 IAM 侧登录关系与在线访问；接入应用自行清理本地会话、Cookie 与离线凭证。

## 网关配置发布

启用的未删除应用凭 Internal API Secret 校验、预览与发布本 scope 配置。校验/预览只读；正式发布仅在显式开启 `prune` 时删除本 scope 下的 `repo-manifest` 资源，且待删 Consumer 有独立子凭据时写入前拒绝。单实例串行执行并在失败后有界补偿（期间可能短暂混用新旧配置）；超时断连时原发布可能继续；补偿失败或结果未知会阻断该实例后续发布，须人工核验现场后重启解阻。
