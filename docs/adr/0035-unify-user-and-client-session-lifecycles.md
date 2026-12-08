---
status: accepted
---

# 统一两类会话生命周期、Redis 实时权威与协议边界

UserSession 表示固定期限的根登录，ClientSession 表示根登录与单个 Client 的应用关系（可跨协议复用且受根期限约束）。`session-kernel` 持有协议中性关系与精确撤销，`apps/iam-backend/src/protocols/` 中的 `custom-sso` 和 `oidc` 各自持有完整协议能力，`auth-api` / `sso-api` / `admin-api` 负责根认证与 HTTP 适配。实现契约见 [Session Kernel README](../../apps/iam-backend/src/identity/session-kernel/README.md)。

## Redis 实时权威与模块所有权

- **非缓存权威与统一服务端时钟**：UserSession、ClientSession 与 Temporary Login Restriction 以 Redis 为实时权威，不视为可从 PostgreSQL 或审计重建的缓存（接受 Redis 丢失即会话与限制丢失的代价）。在线生命周期时间统一取自 Redis 服务端时钟而非各应用本地时钟，接受后不在响应前重裁；关联索引不得早于仍有效对象过期，运维仍须保证主从时钟同步与 failover 验证。
- **内聚协议与无跨存储大事务**：不将 Cookie、HTTP 错误塞进 Kernel，也不只抽 Redis 零件让 app 拼协议；Kernel 不解释 Subject Access 或主体投影。代价是无跨 PG/Redis/外部服务的原子大事务，每层须明示失败后已生效作用与恢复 owner。离线全量清理由 Ops 直接调用 `identity/session-kernel/maintenance`，在显式 namespace 前缀下扫描并执行 `UNLINK`。清理只处理键名，范围内用户须重新登录。

## 关系终止、配置维护与凭据

- **固定期限内刷新认证事实**。同用户重认证经 `reauthenticateObservedUserSession` 原地刷新 `authTime` 和 `amr`，保留原到期时间、其他 `ClientSession` 和 Redis v1 记录结构，支持滚动发布期间共读。
- **精确捕获撤销与不自动撤会话**：批量撤销先固定原实例集合（重试仅限原批次失败/未知项），避免重扫波及新建会话或引入持久任务。本人改密保留既有会话。找回密码（#530）在重置事务提交后按主体尽力撤销活跃 `UserSession` 及其关联 `ClientSession`。全部下线保当前根撤应用；配置编辑、启停、切换协议与轮换 Secret 均保留既有关系（与 Maintenance 暂停通行互补），永久终止走显式撤销。
- **可审计 SSO Secret 明文存储**：SSO Secret 保存可读取原文并经独立审计提交后交付，省去专用恢复密文与加密 owner，代价是具备数据库或备份读权限者可获取凭据；不设主动双值宽限期。

## 一次消费、失败撤销与直接 Token 定位

- **Code 单次消费**。Code 消费后成败均不恢复，省去 reservation 与持久恢复。Custom SSO 经持有 Secret 的服务端调用 `POST /sso/token`，在通过认证并定位原 `ClientSession` 后兑换失败时有界尝试撤销该会话。见 [ADR-0064](0064-unify-custom-sso-callbacks-with-gateway-plugin.md)。
- **OIDC 重放与交付补偿**。Redis 在原 Code 期限内以 `code-used` 记录其签发的 Access Token 摘要。识别到已兑换的 Code 时返回 `invalid_grant`，并有界尝试仅撤销该枚 Access Token。保存或交付 Token 失败时用 `token-state.remove` 按原记录执行 CAS 补偿。参见 [RFC 6749 § 4.1.2](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2)。
- **OIDC 应用会话撤销条件**。仅通过凭据认证的 Confidential Client 在消费并确认原 Code 后，若进入 Token 保存前失败，或 Token 补偿结果未知，才有界尝试撤销原 `ClientSession`。Public Client、客户端凭据未通过、未知 Code、Maintenance 与消费前参数错误均保留 `ClientSession`。
- **Bearer 摘要直接定位**：使用随机 bearer 摘要直接定位 Token 状态（内部 Token ID 与 bearer 分离），省去正向查找表，接受随机唯一性与防覆盖边界。
