# 后端架构与实现约定

## 运行时、分层与装配

[模块依赖](../../scripts/architecture-guard.ts)和[角色入口](../../apps/iam-backend/src/entry)描述静态边界。变更跨模块时，关键问题是哪一方拥有业务事实、哪一方能恢复失败。源写入由目录维护，目录发布与身份判断可能观察到不同时间点，见[数据权威与恢复责任](system-architecture.md#数据权威来源与恢复责任)。

## 事务与写入恢复

### Transactions 与 afterCommit

提交后网络、缓存或队列失败时，已经写入的业务事实依然有效。需要可恢复的传播时，把待处理事实与源写入放入同一事务。队列唤醒可能丢失，恢复依赖[持久化版本](../../apps/iam-backend/src/documents/core/README.md)。

### Admin 同对象写入规范

锁定已有对象后，重新判断权限、状态与关联范围。只读预检不能排除并发创建。典型案例是[委托人尚无任何委托时的竞争](../adr/0020-provide-fail-closed-privilege-delegation-resolution.md)。涉及任职级联时见[任职生命周期](../../apps/iam-backend/src/directory/assignment-resolution/README.md#任职生命周期)。

### Admin 写入结果与失败恢复

响应丢失会让调用者无法判断提交结果。先重读业务状态，再决定能否重试。会话撤销先作用于 Redis，随后审计失败也可能已经生效。交付 SSO Secret 原文则要先确认审计提交，避免无人能追溯的披露。见 [ADR-0025](../adr/0025-align-admin-mutation-results-with-committed-facts.md)。

## 认证、会话与访问控制

同一次独立操作使用一次[账号访问判断](../../apps/iam-backend/src/identity/subject-access/README.md)。应用配置与凭据各有[缓存窗口](../../apps/iam-backend/src/identity/client-snapshot/README.md)。资料披露依赖已发布事实，不能据此推断账号此刻可用。

### Custom SSO、OIDC 与企微扫码续接

协议共同使用根会话，但各自拥有授权与补偿。多入口部署尤其要核对浏览器回到的 origin、代理重写和协议状态所在的 Redis 命名空间。详见[接入方责任](../features/application-integration.md)。

## 审计与日志

业务审计回答谁改变了哪些事实。运行日志用于定位请求失败，无法代替审计记录。诊断需要区分失败原因，同时避免将凭据、请求原文和数据库错误交付给调用方。见[审计时机](../features/roles-and-authorization.md#审计日志)。
