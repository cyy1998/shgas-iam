---
status: accepted
---

# 按信任边界与流量模型拆分公共 API 运行时

原单体 `apps/api` 在同一进程混装终端认证、高并发协议/网关 `forward-auth` 与重型目录查询，并集中持有 OIDC 私钥、SM2 私钥、企微/短信/CAP 等 60 余项敏感配置。决定将其拆分为 3 个独立无状态服务——`apps/auth-api`（`30000`）、`apps/sso-api`（`30002`）、`apps/integration-api`（`30005`）——并退役 `apps/api`。仅在单进程内模块化无法隔离热路径与 bcrypt/JSONB 负载，也无法收窄私钥权限面；当前规模下不将 OIDC 或委托继续拆为第 4、5 个服务（`sso-api` 内部仍保持 `@iam/oidc` 与 `@iam/custom-sso` 解耦以便未来演进）。

## 关键架构边界与取舍

- **无服务间同步 HTTP RPC**：三服务经共享 `packages/*` 直连 PostgreSQL 与 Redis，避免在 `forward-auth` 等热路径增加网络跳数与级联超时；生产依赖闭包与跨服务导入由 `pnpm check:architecture` 强制隔离。
- **企微扫码归 `auth-api`、Cookie `Path=/` 与能力发现**：扫码依赖企微/短信/SM2/bcrypt/写库，全部归 `auth-api`（仅经 `@iam/oidc/wechat-qr` 消费只读续接能力，不碰 OIDC 签名私钥）。为此将 `oidc_interaction_binding` Cookie 放宽至 `Path=/`（放弃在 APISIX 保留 `/oidc/wechat-qr/*` 反代到 `auth-api`，换取单一规范桌面扫码路径）；登录能力发现归 `auth-api` 的 `GET /api/iam/auth/capabilities`（按是否启用桌面出码返回 `wechatQrEnabled`），`sso-api` 的 `login-guard` 仅裁决续接，不持有企微扫码开关。
- **个人委托收紧为仅 `Client: iam` 根会话**：`/api/iam/delegations/*` 归 `integration-api` 并拒绝非 `iam` Client 与 Custom SSO Local Session，使 `integration-api` 彻底摆脱 `@iam/custom-sso` 依赖。3 个历史内部写接口（供应商组织/联系人）暂留 `integration-api`（目录查询持独立语句超时连接池，欢迎短信复用 `@iam/sms`），不另拆第 4 服务。
- **暂维持统一 PostgreSQL 账号**：`sso-api` 在代码层限定只读业务表与追加审计日志，暂不拆分专用只读 PG 角色以控制首期运维改动面。
- **APISIX 三端点双轨兼容**：`/oidc/*`、`/sso/*` 与 `/api/iam/internal/*` 稳定契约不变，IAM 自有前端切换至规范前缀；对 `/api/iam/public/user-info`、`/api/iam/auth/authz` 与 `/api/iam/auth/internal-authz` 在 APISIX 保留重写别名供第三方平滑迁移。服务入口与共享下沉明细见[系统架构视图](../engineering/system-architecture.md)与[后端架构](../engineering/backend-architecture.md)。
