# Session Kernel

## 会话与可信观察

PostgreSQL 维护固定期限的 `UserSession` 及其 `ClientSession`。查询按数据库时间检查到期和撤销状态，并关联账号状态与访问版本。访问令牌还须匹配所属应用会话，绑定刷新令牌族时须验证该族仍然有效。见 [ADR-0066](../../../../../docs/adr/0066-store-sessions-tokens-and-login-restrictions-in-postgres.md)。

`kernel.run` 在回调完成或抛错后关闭操作。每次操作独立保存可信观察和已验证主体。只有本次操作产生的原对象能用于会话变更或主体读取。复制、序列化、跨操作或跨内核传递的对象都会被拒绝。新操作必须重新解析凭据。

`resolveUserSession` 只查看根会话。认证根会话、应用会话或访问令牌时，内核才为本次操作绑定唯一主体。授权码兑换沿用兑换事务读取应用会话。详见 [Subject Access](../subject-access/README.md)。

## 列表与撤销

列表按到期时间和 UUID 倒序分页。单个应用会话按 `clientSessionId` 终止，根会话按 `principalSessionId` 终止并同时撤销关联的应用会话。按用户下线时，管理员本人只保留当前管理端根会话。重复撤销同一 UUID 不影响后来的登录。

Worker 分批清理过期记录。清理前，过期记录已不能通过在线校验。见[会话生命周期测试](../../../test-integration/identity/session-kernel/session-lifecycle)和[会话管理测试](../../../test-integration/admin/session-management)。
