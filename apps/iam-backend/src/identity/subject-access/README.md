# Subject Access

## 单次操作许可

登录时，`acquireForLogin` 从 PostgreSQL 读取账号状态和访问版本。使用会话时，Session Kernel 已在解析凭据时关联账号并核对版本。`acquireForSession` 只接受当前操作的可信观察。各分支和主体投影可在操作结束前共享同一主体的许可。

账号停用或全量重置密码后，新操作会拒绝旧会话。重新启用账号不会恢复旧访问版本。已获许可的在途操作可以完成。排查时核对账号、会话上的 `access_version` 与操作开始时间。见 [ADR-0066](../../../../../docs/adr/0066-store-sessions-tokens-and-login-restrictions-in-postgres.md) 和[许可与撤销测试](../../../test-integration/identity/subject-access/subject-access)。
