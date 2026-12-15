---
status: accepted
---

# 统一两类会话生命周期与协议边界

`UserSession` 表示固定期限的根登录。`ClientSession` 表示根登录与单个 Client 的应用关系，可跨协议复用，到期时间受根会话约束。[ADR-0066](0066-store-sessions-tokens-and-login-restrictions-in-postgres.md) 将原 Redis 状态迁入 PostgreSQL，并修订撤销与授权码消费规则。

## 模块所有权

[Session Kernel](../../apps/iam-backend/src/identity/session-kernel/README.md) 管理会话关系、有效期和撤销。Custom SSO 和 OIDC 分别校验协议参数并处理授权。各 API 入口处理 Cookie 与 HTTP 错误。

## 关系终止、配置维护与凭据

- 同用户重认证原地刷新 `authTime` 和 `amr`，保留固定到期时间和其他应用会话。
- 单独终止应用会话保留根登录，终止根登录同时终止关联的应用会话。本人改密保留既有会话。找回密码使全部既有会话失效。
- 编辑应用配置、启停、切换协议和轮换 Secret 保留会话。维护状态暂停通行，删除应用在同一事务中终止其应用会话。
- SSO Secret 保存可读取原文，独立审计提交后交付。具备数据库或备份读权限者可获取凭据。轮换时无双值宽限期。

## 一次消费、失败撤销与直接 Token 定位

OIDC Public、OIDC Confidential 与 Custom SSO 共用授权码消费规则。消费后若校验、资料投影或签发失败，保留原应用会话，调用方须重新授权。授权码有效期内识别到重放时，拒绝兑换并撤销该码签发的 Token 和关联令牌族。参见 [RFC 6749 第 4.1.2 节](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2)。

随机 bearer 的摘要直接定位 Token 记录。内部 Token ID 与 bearer 分离。
