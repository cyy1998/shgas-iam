# Subject Access

## 登录资格

首次登录和企微绑定用 `checkLogin` 查询 PostgreSQL 账号状态。检查通过后返回用户 ID、主体标识和访问版本。创建会话时，数据库事务再次核对账号状态和版本。

登录适配器只查看浏览器原来的根会话。同一账号且版本一致时，重新认证沿用根会话、固定到期时间和其他应用会话。换号时，适配器先为新账号准备会话，再撤销旧根会话。查看旧会话和退出都无需取得主体资料读取许可。

## 已有会话

[Session Kernel](../session-kernel/README.md) 解析凭据时联查账号状态和访问版本。认证入口在本次操作内交付 `VerifiedSubject`。投影和管理端读取身份时复用该主体，不再查询账号资格。操作结束后，原主体不能用于新的读取。

账号停用或全量重置密码后，新操作会拒绝旧会话。重新启用账号不会恢复旧访问版本。已获许可的在途操作可以完成。排查时核对账号、会话上的 `access_version` 与操作开始时间。见 [ADR-0066](../../../../../docs/adr/0066-store-sessions-tokens-and-login-restrictions-in-postgres.md) 和[许可与撤销测试](../../../test-integration/identity/subject-access/subject-access)。
