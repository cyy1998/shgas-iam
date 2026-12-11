# IAM 文档索引

仓库级 Agent 规则入口见 [AGENTS.md](../AGENTS.md)，本地运行见 [README.md](../README.md)，领域术语见 [GLOSSARY.md](../GLOSSARY.md)，AFK 接入契约见 [.sandcastle/repo.yaml](../.sandcastle/repo.yaml)。

## 维护方式

- 通用开发入口归根 `README.md`，Agent 任务路由归 `AGENTS.md`，领域术语归 `GLOSSARY.md`。决策与取舍归 `docs/adr/`，退役编号不复用、不重排。
- 跨应用工程约定归 `docs/engineering/`，业务不变量归 `docs/features/`，管理员与第三方操作归 `docs/guides/`，运维步骤归 `docs/releases/`。
- 模块的导出、实现约束和代码入口归对应模块的 README。字段定义、可用命令和默认配置以代码、配置及 OpenAPI 为准。
- 本页统一登记 `docs/` 下的主题文档、应用、包、后端模块及系统测试资产 README。增删或移动这些文件时同步清单，调整引用后运行 `pnpm check:docs` 与 `git diff --check`。
- 历史版本可从 Git 按文件查阅。[固定快照 `73315e4c`](https://github.com/cyy1998/shgas-iam/tree/73315e4cef6f96dd79b29e18f74d68af30e559ec/docs)保存早期功能和 ADR 原文，[归档标签 `archive/openspec-and-scratch-2026-11`](https://github.com/cyy1998/shgas-iam/tree/archive/openspec-and-scratch-2026-11)保存旧 `openspec/` 与 `.scratch/`。

## 文档清单

### 架构决策

- [ADR-0011](adr/0011-model-employment-as-an-immutable-tenure-lifecycle.md) — 不可重开任职期、按日有效期与责任联动
- [ADR-0013](adr/0013-guard-login-page-reentry-with-authentication-continuation.md) — 登录页认证续接守卫与图片验证码操作绑定
- [ADR-0014](adr/0014-model-organization-responsibility-as-employment-bound-fact.md) — 任职绑定的非授权组织责任与并发边界
- [ADR-0017](adr/0017-centralize-admin-role-policy-with-request-time-scope.md) — Admin 请求时授权与 HR 双端范围
- [ADR-0020](adr/0020-provide-fail-closed-privilege-delegation-resolution.md) — 单 Client 委托、失败关闭解析与按委托人锁写
- [ADR-0025](adr/0025-align-admin-mutation-results-with-committed-facts.md) — Admin 同对象写入、引用完整性与 no-op 审计
- [ADR-0029](adr/0029-check-subject-access-once-per-business-operation.md) — 单次业务操作 Subject Access 许可与在途边界
- [ADR-0032](adr/0032-consume-published-subject-facts-for-authorization.md) — 共享主体投影、服务端 Catalog 与自定义属性统一披露
- [ADR-0035](adr/0035-unify-user-and-client-session-lifecycles.md) — 两类会话模型、Redis 状态与时钟权威及一次消费
- [ADR-0036](adr/0036-bind-oidc-to-internal-and-external-issuers.md) — 单实例固定 origin/issuer、多入口独立容器隔离与域名 Cookie 隔离
- [ADR-0044](adr/0044-publish-gateway-configurations-through-a-stateless-api.md) — 无状态 Gateway API、单实例串行与有界补偿
- [ADR-0046](adr/0046-unify-user-and-organization-read-documents.md) — 统一用户/组织文档模型、Internal Filter DSL 与恢复
- [ADR-0047](adr/0047-separate-operations-cli-from-worker.md) — 人工维护 Ops CLI 与常驻 Worker 分离
- [ADR-0049](adr/0049-compose-roles-across-clients.md) — 角色模型、全局与跨 Client 组合继承及集中解析
- [ADR-0051](adr/0051-enforce-admission-before-issuing-application-login-grants.md) — 新应用授权前准入检查与协议拒绝行为
- [ADR-0052](adr/0052-complete-wecom-qr-login-at-the-originating-browser.md) — 企微跨设备扫码登录、多身份绑定与旧接口兼容
- [ADR-0057](adr/0057-split-public-api-by-trust-and-traffic-boundaries.md) — 公共 API 进程隔离与后端共享镜像
- [ADR-0060](adr/0060-unify-test-architecture-sandbox-and-ci-gate.md) — 纯 Linux 基线、测试分层、单容器沙箱与 `ci-gate`
- [ADR-0061](adr/0061-delegate-afk-orchestration-to-shgas-afk-thin-contract.md) — AFK 编排迁出至独立 `shgas-afk` 服务与薄接入契约
- [ADR-0062](adr/0062-decompose-directory-documents-and-optimize-filter-dsl.md) — 目录文档列级垂直拆块、信任写入按需投影与 Filter DSL 三级索引下推
- [ADR-0063](adr/0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md) — PostgreSQL 持久权威、账号访问版本、短 TTL 缓存与审计日志降级
- [ADR-0064](adr/0064-unify-custom-sso-callbacks-with-gateway-plugin.md) — Custom SSO 显式回调地址、统一兑换与 APISIX 回调插件
- [ADR-0065](adr/0065-make-organization-responsibility-types-configurable.md) — 管理员可配置组织责任类型、`open_cardinality` 复合外键级联与类型优先锁序

### 工程文档

- [系统架构视图](engineering/system-architecture.md) — 逻辑拓扑、请求入口、信任边界、数据权威与恢复责任
- [后端架构与实现约定](engineering/backend-architecture.md) — 后端模块、角色入口、事务、协议与审计日志
- [前端架构](engineering/frontend-architecture.md) — Admin/SSO 页面、请求、权限 fail-closed 与登录守卫
- [共享契约与数据库](engineering/contracts-and-database.md) — 浏览器契约包、Admin tRPC 类型、仓储与迁移
- [测试与验证](engineering/testing.md) — 验证分层、角色可达性、E2E 镜像与 CI

### 功能说明

- [用户、组织与任职](features/directory-management.md) — 账号与任职生命周期、组织责任、自定义属性与目录搜索
- [角色、管理授权与审计](features/roles-and-authorization.md) — 角色授予披露、Admin/HR 范围与三类审计时机
- [登录与会话](features/login-and-session.md) — 验证码降级、短信冷却、企微扫码、访问版本与会话撤销
- [应用接入](features/application-integration.md) — 应用配置与凭据、应用准入、单点登录、资料披露与网关发布
- [应用委托](features/client-delegation.md) — 固定绑定、按委托人锁写、期间冲突与失败关闭解析

### 使用与接入指南

- [接入通用约定](guides/shared-conventions.md) — 凭据与入口选择、非生产 OpenAPI、单点登录共同规则
- [管理后台操作](guides/admin.md) — 凭据轮换、高影响操作边界、生效延迟与失败升级
- [OIDC 接入指南](guides/oidc.md) — 端点、最小示例、Scope 披露、CORS 与退出
- [Custom SSO 接入指南](guides/custom-sso.md) — 业务后端与网关接入、编码规则、OA/微信登录与错误表
- [Internal API 接入](guides/internal-api.md) — 目录 Filter DSL 语义避坑、精确详情与 M2M 委托解析
- [网关配置接入](guides/gateway.md) — 凭据、YAML、校验/预览/发布与失败处理

### 发布与维护

- [运维通用约定](releases/ops-conventions.md) — 环境与秘密、停流排空、核验与恢复
- [部署与发布](releases/deployment.md) — 首次部署与空库初始化、常规更新、前端回退与定向停止
- [数据维护](releases/data-maintenance.md) — Document 修复、全量重建、PostgreSQL 核验与周期监控
- [登录与会话](releases/authentication-and-session.md) — 密码凭证、企微扫码、OIDC 密钥、会话清理与缓存异常核验
- [网关管理](releases/apisix-gateway-release.md) — APISIX 路由与代理配置、HTTP 发布、数据面检查与恢复

### 模块实现契约

- [Documents](../apps/iam-backend/src/documents/core/README.md) — 目录文档列布局、失效与发布、搜索和全列核验
- [Subject Access](../apps/iam-backend/src/identity/subject-access/README.md) — 单次操作许可、访问版本与账号事实缓存
- [Client Snapshot](../apps/iam-backend/src/identity/client-snapshot/README.md) — 协议配置与凭据快照、通用 Client 缓存和提交后失效
- [Session Kernel](../apps/iam-backend/src/identity/session-kernel/README.md) — 会话时钟、可信观察、列表与精确撤销
- [Refresh Token Family](../apps/iam-backend/src/identity/refresh-token-family/README.md) — 在线刷新令牌族原子轮换、宽限缓存、重放撤销与共享续期不变量
- [Assignment Resolution](../apps/iam-backend/src/directory/assignment-resolution/README.md) — 角色与组织责任解析、任职结束协调
- [Worker](../apps/iam-backend/src/surfaces/worker/README.md) — 常驻消费、周期 repair 和任职有效期任务
- [Ops](../apps/iam-backend/src/surfaces/ops/README.md) — 一次性命令入口与资源隔离
- [Gateway](../apps/gateway/README.md) — APISIX 发布服务的代码入口、串行执行与补偿
- [系统测试资产](../e2e/system/test-assets/README.md) — 容器 E2E 夹具与初始化资产

### 已取代决策

- [ADR-0021](adr/0021-bind-protocol-runtime-cache-consistency-to-snapshot-acquisition.md) — Client Snapshot 缓存代际控制与显式修复，已由 [ADR-0063](adr/0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md) 取代
- [ADR-0038](adr/0038-derive-managed-sso-callback-from-redirect-origin.md) — Custom SSO 显式回调类型与托管 origin 推导，已由 [ADR-0064](adr/0064-unify-custom-sso-callbacks-with-gateway-plugin.md) 取代
- [ADR-0059](adr/0059-adopt-native-sandcastle-afk-orchestration.md) — 原生 Sandcastle SDK 单目录无特权 AFK 编排，已由 [ADR-0061](adr/0061-delegate-afk-orchestration-to-shgas-afk-thin-contract.md) 取代
