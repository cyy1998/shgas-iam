# IAM 文档索引

仓库级 Agent 规则入口见 [AGENTS.md](../AGENTS.md)，本地运行见 [README.md](../README.md)，领域术语见 [GLOSSARY.md](../GLOSSARY.md)，AFK 接入契约见 [.sandcastle/repo.yaml](../.sandcastle/repo.yaml)。

## 维护方式

- **单一出处**：术语归 `GLOSSARY.md`，决策与取舍归 `docs/adr/`（删除编号不复用、不重排），工程约束归 `docs/engineering/`，业务不变量归 `docs/features/`，管理员与第三方接入归 `docs/guides/`，运维步骤归 `docs/releases/`；字段清单、命令表与类型定义以代码和 OpenAPI 为准。
- **机械校验**：增删或移动 `docs/**/*.md` 时同步下方清单；改动文档后运行 `pnpm check:docs` 与 `git diff --check`。
- **历史追溯**：旧版功能/ADR 原文见[固定快照 `73315e4c`](https://github.com/cyy1998/shgas-iam/tree/73315e4cef6f96dd79b29e18f74d68af30e559ec/docs)，归档 `openspec/` 与 `.scratch/` 见不可变标签 [`archive/openspec-and-scratch-2026-11`](https://github.com/cyy1998/shgas-iam/tree/archive/openspec-and-scratch-2026-11)（`44e25433`）；均不作为当前实现依据。

## 文档清单

### 架构决策

- [ADR-0011](adr/0011-model-employment-as-an-immutable-tenure-lifecycle.md) — 不可重开任职期、按日有效期与责任联动
- [ADR-0013](adr/0013-guard-login-page-reentry-with-authentication-continuation.md) — 登录页认证续接守卫与图片验证码操作绑定
- [ADR-0014](adr/0014-model-organization-responsibility-as-employment-bound-fact.md) — 任职绑定的非授权组织责任与并发边界
- [ADR-0017](adr/0017-centralize-admin-role-policy-with-request-time-scope.md) — Admin 请求时授权与 HR 双端范围
- [ADR-0020](adr/0020-provide-fail-closed-privilege-delegation-resolution.md) — 单 Client 委托、失败关闭解析与按委托人锁写
- [ADR-0021](adr/0021-bind-protocol-runtime-cache-consistency-to-snapshot-acquisition.md) — Client Snapshot 获取时一致性与显式修复
- [ADR-0025](adr/0025-align-admin-mutation-results-with-committed-facts.md) — Admin 同对象写入、引用完整性与三态恢复
- [ADR-0029](adr/0029-check-subject-access-once-per-business-operation.md) — 单次业务操作 Subject Access 许可与在途边界
- [ADR-0032](adr/0032-consume-published-subject-facts-for-authorization.md) — 共享主体投影、服务端 Catalog 与自定义属性统一披露
- [ADR-0035](adr/0035-unify-user-and-client-session-lifecycles.md) — 两类会话模型、Redis 状态与时钟权威及一次消费
- [ADR-0036](adr/0036-bind-oidc-to-internal-and-external-issuers.md) — OIDC 固定双 issuer 与域名 Cookie 隔离
- [ADR-0038](adr/0038-derive-managed-sso-callback-from-redirect-origin.md) — Custom SSO 显式回调类型与托管 origin 推导
- [ADR-0044](adr/0044-publish-gateway-configurations-through-a-stateless-api.md) — 无状态 Gateway API、单实例串行与有界补偿
- [ADR-0046](adr/0046-unify-user-and-organization-read-documents.md) — 统一用户/组织文档模型、Internal Filter DSL 与恢复
- [ADR-0047](adr/0047-separate-operations-cli-from-worker.md) — 人工维护 Ops CLI 与常驻 Worker 分离
- [ADR-0049](adr/0049-compose-roles-across-clients.md) — 角色模型、全局与跨 Client 组合继承及集中解析
- [ADR-0051](adr/0051-enforce-admission-before-issuing-application-login-grants.md) — 新应用授权前准入检查与协议拒绝行为
- [ADR-0052](adr/0052-complete-wecom-qr-login-at-the-originating-browser.md) — 企微跨设备扫码登录、多身份绑定与旧接口兼容
- [ADR-0057](adr/0057-split-public-api-by-trust-and-traffic-boundaries.md) — 按信任与流量边界拆分三大公共 API
- [ADR-0059](adr/0059-adopt-native-sandcastle-afk-orchestration.md) — 原生 Sandcastle SDK 单目录无特权 AFK 编排（已由 ADR-0061 取代）
- [ADR-0060](adr/0060-unify-test-architecture-sandbox-and-ci-gate.md) — 纯 Linux 基线、测试分层、单容器沙箱与 `ci-gate`
- [ADR-0061](adr/0061-delegate-afk-orchestration-to-shgas-afk-thin-contract.md) — AFK 编排迁出至独立 `shgas-afk` 服务与薄接入契约
- [ADR-0062](adr/0062-decompose-directory-documents-and-optimize-filter-dsl.md) — 目录文档列级垂直拆块、信任写入按需投影与 Filter DSL 三级索引下推

### Agent 工作流

- [代码调查与子代理协作](agents/code-investigation.md) — 只读调查分层、独立评审角色与子代理协作约定
- [领域文档消费规则](agents/domain.md) — 单上下文领域布局、分层消费顺序、术语一致与 ADR 冲突上报
- [GitHub 议题跟踪](agents/issue-tracker.md) — Issue 操作约定、原生任务图、AFK 交接与 Wayfinding
- [Sandcastle AFK 工作流](agents/sandcastle-afk.md) — AFK 设计交接门禁、`linkedBranches`、授权边界与回流
- [Triage Labels](agents/triage-labels.md) — 上游 5 类 canonical triage labels、Spec/ticket 类型与 AFK 控制标签
- [开发工作流补充](agents/workflow.md) — 三轨开发流、分支授权、分级验证节奏与 PR 交付

### 工程文档

- [系统架构视图](engineering/system-architecture.md) — 逻辑拓扑、请求入口、信任边界、数据权威与恢复责任
- [后端架构与实现约定](engineering/backend-architecture.md) — 分层装配、事务与 Admin 写入恢复、协议与审计日志
- [前端架构](engineering/frontend-architecture.md) — Admin/SSO 页面、请求、权限 fail-closed 与登录守卫
- [共享契约与数据库](engineering/contracts-and-database.md) — 共享包选址、浏览器安全边界、DTO 白名单与数据库约定
- [测试与验证](engineering/testing.md) — 验证分层、Bun 异步断言、资源隔离、命令与 CI 关键约定

### 功能说明

- [功能与业务规则入口](features/README.md) — 跨边界业务不变量主题索引
- [用户、组织与任职](features/directory-management.md) — 任职状态计算、组织责任、自定义属性与目录搜索
- [角色、管理授权与审计](features/roles-and-authorization.md) — 角色授予披露、Admin/HR 范围与三类审计时机
- [登录与会话](features/login-and-session.md) — 验证码降级、短信冷却、企微扫码、改密与会话撤销
- [应用接入](features/application-integration.md) — 应用配置与凭据、应用准入、单点登录、资料披露与网关发布
- [应用委托](features/client-delegation.md) — 委托期间冲突、固定绑定、删除阻塞与 fail-closed 解析

### 使用与接入指南

- [使用与接入指南入口](guides/README.md) — 管理员与第三方应用接入总览、凭据速查与 OpenAPI 入口
- [管理后台操作](guides/admin.md) — 凭据轮换、高影响操作边界、生效延迟与失败升级
- [OIDC 接入指南](guides/oidc.md) — 端点、最小示例、Scope 披露、CORS 与退出
- [Custom SSO 接入指南](guides/custom-sso.md) — 业务/托管接入、编码规则、OA/微信登录与错误表
- [Internal API 接入](guides/internal-api.md) — 目录 Filter DSL 语义避坑、精确详情与 M2M 委托解析
- [网关配置接入](guides/gateway.md) — 凭据、YAML、校验/预览/发布与失败处理

### 发布与维护

- [运维操作入口](releases/README.md) — 运维任务导航与通用约定
- [部署与发布](releases/deployment.md) — 首次部署与空库初始化、常规更新、前端回退与定向停止
- [2026-11 临时升级笔记](releases/upgrading-2026-11.md) — 2026-11 批次协调升级与历史审计规范化（全环境上线后删除）
- [数据维护](releases/data-maintenance.md) — Document 修复与全量重建、Subject Access 恢复与周期监控
- [登录与会话](releases/authentication-and-session.md) — 密码凭证、企微扫码、OIDC 密钥、会话清理与 Snapshot 修复
- [网关管理](releases/apisix-gateway-release.md) — APISIX 路由与代理配置、HTTP 发布、数据面检查与恢复
