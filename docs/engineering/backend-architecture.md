# 后端架构与实现约定

## 运行时、分层与装配

[模块依赖](../../scripts/architecture-guard.ts)和[角色入口](../../apps/iam-backend/src/entry)描述静态边界。变更跨模块时，关键问题是哪一方拥有业务事实、哪一方能恢复失败。源写入由目录维护，目录发布与身份判断可能观察到不同时间点，见[数据权威与恢复责任](system-architecture.md#数据权威来源与恢复责任)。

`directory/domain/`、业务策略和核心用例通过参数接收数据与操作，单测无需启动 HTTP 服务、数据库或 Redis。协议模块不直接访问数据库。`internal/` 只对其父目录及下级目录开放，同一业务模块中的其他子模块也须走公开接口。

网关由 `composition/` 装配 HTTP 路由、应用用例和适配器。`http/` 调用 `application/`，用例依赖 `domain/`，通过注入的接口访问 APISIX 和 PostgreSQL。各适配器之间不互相导入。

`pnpm check:architecture` 检查后端、网关和共享契约的文件环、模块环与核心依赖，再运行[守卫回归测试](../../scripts/__tests__/architecture-guard.test.ts)。类型导入和再导出也计入依赖图。

## 事务与写入恢复

### Transactions 与 afterCommit

提交后网络、缓存或队列失败时，已经写入的业务事实依然有效。需要可恢复的传播时，把待处理事实与源写入放入同一事务。队列唤醒可能丢失，恢复依赖[持久化版本](../../apps/iam-backend/src/documents/core/README.md)。

### Admin 同对象写入规范

锁定已有对象后，重新判断权限、状态与关联范围。只读预检不能排除并发创建。典型案例是[委托人尚无任何委托时的竞争](../adr/0020-provide-fail-closed-privilege-delegation-resolution.md)。涉及任职级联时见[任职生命周期](../../apps/iam-backend/src/directory/assignment-resolution/README.md#任职生命周期)。

删除组织或岗位时，事务先用 `FOR UPDATE` 锁定目标，再按 ID 顺序锁定受影响的任职、责任任命和应用委托。遇到其他事务已锁定的关联行，删除会立即退出并要求重新预览，避免与先锁任职再校验目标的转岗事务互相等待。新增引用在写入前用 `FOR KEY SHARE` 复核组织或岗位。新增任命还要用 `FOR SHARE` 复核持有任职。这样先完成的新增会进入删除复核，先完成的删除会使新增失败。普通资料修改使用 `FOR NO KEY UPDATE`，允许其他事务同时引用该对象。

预览在只读事务中使用可重复读快照，不锁定关联行。确认删除时，服务端按本次授权重新计算[删除影响](../../apps/iam-backend/src/directory/admin/deletion-impact.ts)。目标 ID 或清单版本不符时，管理员须重新预览。确认通过后，关系结束、逐项审计、目录变更和软删除在同一事务内提交。用删除审计中的 `batchId` 可以关联各项审计中的 `cause.batchId`。见[确认删除集成测试](../../apps/iam-backend/test-integration/admin/organization/confirmed-deletion.integration.test.ts)。

### Admin 写入结果与失败恢复

响应丢失会让调用者无法判断提交结果。先重读业务状态，再决定能否重试。会话撤销与解除临时登录限制在同一 PostgreSQL 事务内写入审计。审计失败时事务回滚。交付 SSO Secret 原文则要先确认审计提交，避免无人能追溯的披露。见 [ADR-0025](../adr/0025-align-admin-mutation-results-with-committed-facts.md)。

## 认证、会话与访问控制

同一次独立操作使用一次[账号访问判断](../../apps/iam-backend/src/identity/subject-access/README.md)。应用配置使用[短期缓存](../../apps/iam-backend/src/identity/client-snapshot/README.md)，SSO 客户端凭据逐次查询 PostgreSQL。资料披露依赖已发布事实，不能据此推断账号此刻可用。

### Custom SSO、OIDC 与企微扫码续接

两种协议共用根会话和[授权码兑换事务](../adr/0066-store-sessions-tokens-and-login-restrictions-in-postgres.md)，各自校验协议参数。多入口部署须核对浏览器回到的 origin、代理重写和共享的 PostgreSQL 库。详见[接入方责任](../features/application-integration.md)。

## 审计与日志

业务审计回答谁改变了哪些事实。运行日志用于定位请求失败，无法代替审计记录。诊断需要区分失败原因，同时避免将凭据、请求原文和数据库错误交付给调用方。见[审计时机](../features/roles-and-authorization.md#审计日志)。
