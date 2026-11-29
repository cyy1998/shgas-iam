# IAM 文档索引

按当前任务选择入口并核对目标文档状态。下方完整清单供按目录检索。

## 状态约定

| Status       | 含义                                 | 维护要求                                        |
| ------------ | ------------------------------------ | ----------------------------------------------- |
| Current      | 当前可作为实现、排障或发布依据       | 记录 `Last verified` 和 `Next review`，逾期提醒 |
| Needs Review | 可能仍有用，但需要重新核对           | 允许通过检查，但不应作为唯一依据                |
| Historical   | 已完成的发布记录、审查记录或决策快照 | 不要求周期性复查                                |
| Stale        | 已知不再反映当前代码或架构           | 备注说明失效原因，有替代文档时提供入口          |

## 当前事实与修改目标

判断当前行为时，证据优先级为：

1. 实现、生效配置与可执行测试结果；
2. 本索引标记为 `Current` 的维护文档；
3. 其他历史线索。

证据冲突时须记录并调查差异，不得用文档声明覆盖已观察到的行为。修改目标以用户当前授权和适用 spec/ticket 的验收要求界定范围，以 `GLOSSARY.md`、已接受 ADR 和当前工程文档约束实现；目标依据冲突或范围不清时先澄清再实施。

仓库级指令从 `AGENTS.md` 进入，运行和环境入口见 `README.md`。

## 按任务阅读

| 任务                         | 入口                                                                                                                                                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 启动项目、查找代码           | [README](../README.md)、[仓库地图](engineering/repository-map.md)                                                                                                                                                                                                                     |
| 修改代码或开展设计           | [仓库规则路由](../AGENTS.md)、[系统架构](engineering/system-architecture.md)                                                                                                                                                                                                          |
| 修改 Admin 写入              | [事务与锁序](engineering/backend-architecture.md#admin-同对象写入规范)、[响应与失败恢复](engineering/backend-architecture.md#admin-写入结果与失败恢复)                                                                                                                                |
| 运行开发命令、编写或排查测试 | [命令入口](engineering/commands.md)、[测试与验证](engineering/testing.md)                                                                                                                                                                                                             |
| 理解功能或修改业务规则       | [功能与业务规则](features/README.md)、[领域语言](../GLOSSARY.md)、[ADR 清单](#架构决策)                                                                                                                                                                                               |
| 管理 IAM                     | [管理员操作](guides/README.md#管理员操作)                                                                                                                                                                                                                                             |
| 接入第三方应用               | [第三方接入](guides/README.md#第三方接入)，接口字段与响应沿指南查代码                                                                                                                                                                                                                 |
| 升级、恢复或发布             | [运维操作入口](releases/README.md)、[数据维护](releases/data-maintenance.md)、[发布手册清单](#发布与维护)                                                                                                                                                                             |
| 追溯旧设计与候选验收         | [精简前的固定文档快照](https://github.com/cyy1998/shgas-iam/tree/73315e4cef6f96dd79b29e18f74d68af30e559ec/docs/features)与 [openspec/.scratch 归档标签](https://github.com/cyy1998/shgas-iam/tree/archive/openspec-and-scratch-2026-11)（`44e25433`）；均不作为当前实现或本次验证依据 |

## 维护方式

- **单一出处**。每类规则只保留一个维护出处：领域术语在 `GLOSSARY.md`，架构决策在 ADR，工程约束在 `engineering/`，运维步骤在 `releases/`，业务规则在 `features/`，操作与接入步骤在 `guides/`。字段、类型、错误码和算法细节以代码为准，文档只链接出处、不复制清单。
- **索引与交付边界**。本索引只登记文档用途、状态和替代关系；实施进度、候选 SHA、测试记录和验收结论留在 issue 或 Git 历史，不追加到入口文档。`Current` 表示文档当前可用，不代表目标已合入或部署。
- **各目录职责**
  - `features`：面向开发者与 AI，按主要功能维护用途、参与角色、权限范围、生命周期、跨功能影响和失败语义；仅摘要必要的工程限制并链接出处。
  - `guides`：面向管理员与接入方，按任务维护界面操作、配置、调用示例、结果判断与后续处理；不另建 API reference 副本。
  - `engineering`：面向开发者与代码 Agent，涵盖仓库地图、命令入口、测试与验证、系统概要及各架构专题；单包或单 app 机制就近写在各自 README，仅保留关键验证入口及当前兼容与恢复限制。
  - `releases`：按运维任务组织为入口与专题，保留适用条件、前提、步骤、完成标准与失败处理。元数据统一维护在[发布与维护](#发布与维护)，每篇开头链接对应条目；一次性升级与旧代迁移通过[运维入口](releases/README.md#一次性迁移与旧版本)追溯。
  - `adr`：按独立决策组织，保留当前决定、理由、拒绝方案与代价，不按实施切片新增；合并时须保留独有取舍。原编号与路径不变，删除编号不复用、不重排，新决策递增编号；历史原文通过固定 Git 历史追溯，不建跳转壳。
- **变更与检查**。优先更新已有主题，不按页面、实体或 ticket 新建长期文档，也不要求额外验收留证。删除或移动文档、标题前检查入链与锚点；保留历史材料时标记为 `Historical` 或 `Stale`。增删或移动 `docs/**/*.md` 时同步本清单，核实正文后再更新 `Last verified`。文档改动后运行：

```bash
pnpm check:docs
git diff --check
```

文档检查覆盖索引登记、元数据，以及从 `docs/`、根文档（`README.md`、`AGENTS.md`、`GLOSSARY.md`）和 `apps/*/README.md`、`packages/*/README.md` 出发的仓内链接与锚点。复核日期逾期会提示，内容准确性由变更评审确认。

## 文档清单

按主题查找文档；阅读前核对 Status 及适用限制。旧设计与历史决策可从上文固定快照或[运维入口](releases/README.md#一次性迁移与旧版本)追溯。

### 架构决策

<details>
<summary>展开架构决策</summary>

以下登记现行决定、提案与保留的历史记录。运行行为按实现与验证确认。历史原文、已被取代的决策和合并来源见
[固定 ADR 快照](https://github.com/cyy1998/shgas-iam/tree/73315e4cef6f96dd79b29e18f74d68af30e559ec/docs/adr)，各主题文末提供对应原文。

| Document                                                                                | Type     | Status     | Last verified | Next review | Notes                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------- | -------- | ---------- | ------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ADR-0002](adr/0002-centralize-role-assignment-resolution.md)                           | decision | Current    | 2026-11-16    | 2026-12-16  | 独立角色解析与正反向有效性边界。                                                                                                                                                                      |
| [ADR-0004](adr/0004-adopt-upstream-first-matt-skills.md)                                | decision | Current    | 2026-11-30    | 2026-12-30  | 上游优先按白名单采纳工程技能与手动薄适配；`openspec/` 与 `.scratch/` 迁出工作树至不可变归档标签；手动与 AFK 均统一按 `$pr` 创建 PR 交付（Projects `Status` 看板与调用分支对齐条款由 ADR-0059 取代）。 |
| [ADR-0005](adr/0005-keep-live-login-state-in-redis.md)                                  | decision | Current    | 2026-11-16    | 2026-12-16  | Redis 实时状态与生命周期时间权威。                                                                                                                                                                    |
| [ADR-0006](adr/0006-elevate-user-subject-identifier.md)                                 | decision | Current    | 2026-11-16    | 2026-12-16  | 跨协议稳定 Subject Identifier 归属 IAM 身份域。                                                                                                                                                       |
| [ADR-0011](adr/0011-model-employment-as-an-immutable-tenure-lifecycle.md)               | decision | Current    | 2026-11-13    | 2026-12-13  | 按日有效期、未启用状态、自动启停、日期修正、责任联动与旧数据迁移。                                                                                                                                    |
| [ADR-0013](adr/0013-guard-login-page-reentry-with-authentication-continuation.md)       | decision | Current    | 2026-11-16    | 2026-12-16  | 认证续接、已有根复用与新鲜认证边界。                                                                                                                                                                  |
| [ADR-0014](adr/0014-model-organization-responsibility-as-employment-bound-fact.md)      | decision | Current    | 2026-10-21    | 2026-11-21  | 任职绑定的非授权责任事实与并发边界。                                                                                                                                                                  |
| [ADR-0017](adr/0017-centralize-admin-role-policy-with-request-time-scope.md)            | decision | Current    | 2026-11-16    | 2026-12-16  | Admin 请求时授权与 HR 双端范围。                                                                                                                                                                      |
| [ADR-0020](adr/0020-provide-fail-closed-privilege-delegation-resolution.md)             | decision | Current    | 2026-11-16    | 2026-12-16  | 单 Client 委托、调用方隔离、管理分工、写入协调与旧记录清理决定。                                                                                                                                      |
| [ADR-0021](adr/0021-bind-protocol-runtime-cache-consistency-to-snapshot-acquisition.md) | decision | Current    | 2026-11-16    | 2026-12-16  | Snapshot 获取时一致性、传播失败与人工恢复。                                                                                                                                                           |
| [ADR-0024](adr/0024-canonicalize-historical-audit-actions.md)                           | decision | Current    | 2026-11-16    | 2026-12-16  | 规范审计 action 与退出运行时别名的取舍。                                                                                                                                                              |
| [ADR-0025](adr/0025-align-admin-mutation-results-with-committed-facts.md)               | decision | Current    | 2026-11-16    | 2026-12-16  | Admin 同对象写入、no-op 与提交后恢复。                                                                                                                                                                |
| [ADR-0028](adr/0028-extract-session-and-grant-state.md)                                 | decision | Current    | 2026-11-16    | 2026-12-16  | 会话核心、协议能力与应用适配的所有权。                                                                                                                                                                |
| [ADR-0029](adr/0029-check-subject-access-once-per-business-operation.md)                | decision | Current    | 2026-11-16    | 2026-12-16  | 单次操作许可与在途账号变化边界。                                                                                                                                                                      |
| [ADR-0032](adr/0032-consume-published-subject-facts-for-authorization.md)               | decision | Current    | 2026-10-26    | 2026-11-26  | 共享投影、服务端 Catalog 与已发布旧事实。                                                                                                                                                             |
| [ADR-0035](adr/0035-unify-user-and-client-session-lifecycles.md)                        | decision | Current    | 2026-11-16    | 2026-12-16  | 两类会话、可恢复通行与永久撤销、一次消费与精确失败作用。                                                                                                                                              |
| [ADR-0036](adr/0036-bind-oidc-to-internal-and-external-issuers.md)                      | decision | Current    | 2026-11-16    | 2026-12-16  | 双 issuer 身份、可信入口与 Cookie 隔离。                                                                                                                                                              |
| [ADR-0038](adr/0038-derive-managed-sso-callback-from-redirect-origin.md)                | decision | Current    | 2026-11-16    | 2026-12-16  | 显式回调类型与 managed origin 信任。                                                                                                                                                                  |
| [ADR-0039](adr/0039-tighten-admin-reference-integrity-and-preserve-history.md)          | decision | Current    | 2026-10-21    | 2026-11-21  | 管理引用完整性、输入规范化与软删除历史；详情按 ADR-0045 收缩。                                                                                                                                        |
| [ADR-0040](adr/0040-retire-orcas-custom-sso-integration.md)                             | decision | Historical | 2026-10-10    | n/a         | ORCAS 退役历史。保留全量清理、维护窗口与外部会话责任的决策依据。                                                                                                                                      |
| [ADR-0041](adr/0041-unify-format-and-lint-with-biome.md)                                | decision | Current    | 2026-11-27    | 2026-12-27  | Biome 与提交时修复；YAML 仅排版并保留专属验证，最终只读检查，Sandcastle 通过 `GIT_CONFIG_*` 复用 `.husky/pre-commit`。                                                                                |
| [ADR-0043](adr/0043-retire-public-and-legacy-internal-directory-search.md)              | decision | Historical | 2026-10-26    | n/a         | 旧目录搜索入口退役历史。现行搜索决定由 ADR-0046 维护。                                                                                                                                                |
| [ADR-0044](adr/0044-publish-gateway-configurations-through-a-stateless-api.md)          | decision | Current    | 2026-11-16    | 2026-12-16  | 无状态 Gateway API、Client 凭据校验、补偿恢复与实例内串行。                                                                                                                                           |
| [ADR-0045](adr/0045-retire-privilege-permission-points.md)                              | decision | Current    | 2026-10-21    | 2026-11-21  | IAM 交付角色事实，应用解释业务权限；保留权限点退役与有效登录态的取舍。                                                                                                                                |
| [ADR-0046](adr/0046-unify-user-and-organization-read-documents.md)                      | decision | Current    | 2026-11-03    | 2026-12-03  | 统一目录文档、Internal DSL、Client 可见性、可靠发布与恢复。                                                                                                                                           |
| [ADR-0047](adr/0047-separate-operations-cli-from-worker.md)                             | decision | Current    | 2026-11-02    | 2026-12-02  | 人工维护命令切换至 Ops CLI、独立配置、同版本镜像及维护 Compose；Worker 保留自动恢复。                                                                                                                 |
| [ADR-0048](adr/0048-model-global-roles-without-client-ownership.md)                     | decision | Current    | 2026-11-10    | 2026-12-10  | 全局角色归属、编码命名空间与应用披露边界。                                                                                                                                                            |
| [ADR-0049](adr/0049-compose-roles-across-clients.md)                                    | decision | Current    | 2026-11-10    | 2026-12-10  | 组合角色授予、应用披露、管理生命周期与发布边界。                                                                                                                                                      |
| [ADR-0050](adr/0050-bind-image-captcha-to-the-required-operation.md)                    | decision | Current    | 2026-11-11    | 2026-12-11  | Cap 求解失败时使用图片验证码，并将证明绑定原操作。                                                                                                                                                    |
| [ADR-0051](adr/0051-enforce-admission-before-issuing-application-login-grants.md)       | decision | Current    | 2026-11-13    | 2026-12-13  | 新应用授权的准入检查、已发布文档时效和协议拒绝行为。                                                                                                                                                  |
| [ADR-0052](adr/0052-complete-wecom-qr-login-at-the-originating-browser.md)              | decision | Current    | 2026-11-14    | 2026-12-14  | 跨设备完成企业微信登录、绑定与手机号唯一性。                                                                                                                                                          |
| [ADR-0053](adr/0053-bind-wecom-identities-through-one-qr-flow.md)                       | decision | Current    | 2026-11-17    | 2026-12-17  | 统一扫码流程、多身份绑定与旧接口兼容。                                                                                                                                                                |
| [ADR-0054](adr/0054-disclose-directory-custom-attributes-to-all-eligible-clients.md)    | decision | Current    | 2026-11-22    | 2026-12-22  | 目录自定义属性向具备入口调用资格的应用统一披露。                                                                                                                                                      |
| [ADR-0057](adr/0057-split-public-api-by-trust-and-traffic-boundaries.md)                | decision | Current    | 2026-11-27    | 2026-12-27  | 将公共 `apps/api` 拆分为 `auth-api`、`sso-api`、`integration-api`，规范前缀与 APISIX 双轨兼容，无同步 RPC（原验证设施由 ADR-0060 取代）。                                                             |
| [ADR-0058](adr/0058-standardize-development-and-runtime-tooling-on-linux.md)            | decision | Current    | 2026-11-28    | 2026-12-28  | 开发、测试、AFK 编排与运行时统一基于纯 Linux，退役跨平台适配与假 `SIGTERM` 夹具（过渡条款由 ADR-0059、ADR-0060 取代）。                                                                               |
| [ADR-0059](adr/0059-adopt-native-sandcastle-afk-orchestration.md)                       | decision | Current    | 2026-11-28    | 2026-12-28  | 基于零补丁 `@ai-hero/sandcastle@0.14.0` 在 `.sandcastle/` 构建无特权单容器 AFK 编排、按需 Merger、PR 交付与收尾。                                                                                     |
| [ADR-0060](adr/0060-unify-test-architecture-sandbox-and-ci-gate.md)                     | decision | Current    | 2026-11-28    | 2026-12-28  | 统一 L1/L2/L3 测试分层与 6 个核心根命令、专用测试端点、前端 Vitest、无特权单容器沙箱、生产容器 E2E 与 `ci-gate` 合入门禁（取代 ADR-0009、0055、0056）。                                               |

</details>

### Agent 工作流

<details>
<summary>展开Agent 工作流</summary>

| Document                                             | Type         | Status  | Last verified | Next review | Notes                                                                                                                                                       |
| ---------------------------------------------------- | ------------ | ------- | ------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [代码调查与双引擎编排](agents/code-investigation.md) | agent-config | Current | 2026-11-27    | 2026-12-27  | T3 双引擎角色与评审编排、只读调查调用策略、升级条件、返回契约与外置记忆。                                                                                   |
| [领域文档规则](agents/domain.md)                     | agent-config | Current | 2026-11-25    | 2026-12-25  | 工程 skills 的领域入口、术语一致性与 ADR 冲突上报规则。                                                                                                     |
| [GitHub 议题跟踪](agents/issue-tracker.md)           | agent-config | Current | 2026-11-30    | 2026-12-30  | GitHub spec、ticket 类型、原生任务图、`linkedBranches` 与 `needs-attention` 暂停、T3 绑定、PR 自动关票与交接。                                              |
| [Sandcastle AFK 工作流](agents/sandcastle-afk.md)    | agent-config | Current | 2026-11-28    | 2026-12-28  | `.sandcastle/` 无特权单容器 AFK 编排、并行实施与按需 Merger、只读双轴评审、PR 交付与收尾；配置与诊断见[AFK 运维手册](../.sandcastle/README.md#启动与诊断)。 |
| [Triage Labels](agents/triage-labels.md)             | agent-config | Current | 2026-11-27    | 2026-12-27  | 默认 canonical triage labels、Spec/ticket 互斥类型与 AFK `agent:light`/`agent:deep`/`needs-attention` 标签字典。                                            |
| [工作流补充](agents/workflow.md)                     | agent-config | Current | 2026-11-30    | 2026-12-30  | 三轨开发流、授权与分支、分级验证节奏（本地 `pnpm check` / `pnpm verify` 与远端 `ci-gate` 合入门禁）及 Fast Track `$pr` 交付。                               |

</details>

### 工程文档

<details>
<summary>展开工程文档</summary>

#### 定位代码与理解系统

| Document                                           | Type         | Status  | Last verified | Next review | Notes                                                                                 |
| -------------------------------------------------- | ------------ | ------- | ------------- | ----------- | ------------------------------------------------------------------------------------- |
| [仓库地图](engineering/repository-map.md)          | architecture | Current | 2026-11-30    | 2026-12-30  | 代码、基础设施、CI 配置、`scripts/` 测试工具、`.sandcastle/` AFK 编排与生成目录定位。 |
| [系统架构视图](engineering/system-architecture.md) | architecture | Current | 2026-11-25    | 2026-12-25  | 拓扑、信任边界、数据权威与恢复分工。                                                  |

#### 修改应用或共享契约

| Document                                                  | Type         | Status  | Last verified | Next review | Notes                                              |
| --------------------------------------------------------- | ------------ | ------- | ------------- | ----------- | -------------------------------------------------- |
| [后端架构与实现约定](engineering/backend-architecture.md) | architecture | Current | 2026-11-25    | 2026-12-25  | 依赖与装配、接口响应、事务与恢复、审计与后台协作。 |
| [前端架构](engineering/frontend-architecture.md)          | architecture | Current | 2026-11-27    | 2026-12-27  | 页面、请求、权限、状态与失败恢复的职责。           |
| [共享契约与数据库](engineering/contracts-and-database.md) | architecture | Current | 2026-11-27    | 2026-12-27  | 代码选址、包出口、运行环境、DTO 演进与持久化边界。 |

#### 编写、运行或排查测试

| Document                                        | Type        | Status  | Last verified | Next review | Notes                                                                                                                                                             |
| ----------------------------------------------- | ----------- | ------- | ------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [测试与验证](engineering/testing.md)            | development | Current | 2026-11-27    | 2026-12-27  | 验证选择、L1/L2/L3 测试编排、专用测试端点、前端 Vitest/MSW、Sandcastle 无特权沙箱验证与生产容器 Full-system E2E。                                                 |
| [构建、测试与开发命令](engineering/commands.md) | development | Current | 2026-11-27    | 2026-12-27  | 6 个核心根命令（`check`/`fix`/`test:unit`/`test:integration`/`test:e2e`/`verify`）、`test:infra:up/down`、workspace 与 Sandcastle CLI、GitHub Actions `ci-gate`。 |

#### 查编码规范

| Document                                          | Type        | Status  | Last verified | Next review | Notes                                           |
| ------------------------------------------------- | ----------- | ------- | ------------- | ----------- | ----------------------------------------------- |
| [编码风格与命名约定](engineering/coding-style.md) | development | Current | 2026-11-27    | 2026-12-27  | TypeScript、formatter、文件命名与 import 风格。 |

</details>

### 功能说明

<details>
<summary>展开功能说明</summary>

面向开发者与 AI，按功能快速查找权限、生命周期、跨功能影响和失败语义。

| Document                                                    | Type    | Status  | Last verified | Next review | Notes                                                |
| ----------------------------------------------------------- | ------- | ------- | ------------- | ----------- | ---------------------------------------------------- |
| [功能与业务规则入口](features/README.md)                    | feature | Current | 2026-11-27    | 2026-12-27  | 按业务功能定位规则与操作指南。                       |
| [用户、组织与任职](features/directory-management.md)        | feature | Current | 2026-11-13    | 2026-12-13  | 用户档案、按日任职有效期、离职、组织责任与目录搜索。 |
| [角色、管理授权与审计](features/roles-and-authorization.md) | feature | Current | 2026-11-27    | 2026-12-27  | 角色授予与披露、Admin 授权、HR 范围和审计。          |
| [登录与会话](features/login-and-session.md)                 | feature | Current | 2026-11-27    | 2026-12-27  | 身份验证、找回密码、改密、登录限制与会话撤销。       |
| [应用接入](features/application-integration.md)             | feature | Current | 2026-11-13    | 2026-12-13  | 应用配置与凭据、准入、单点登录、资料披露与网关发布。 |
| [应用委托](features/client-delegation.md)                   | feature | Current | 2026-11-27    | 2026-12-27  | 委托范围、期间冲突、生命周期与直接代办人解析。       |

</details>

### 接入指南

<details>
<summary>展开接入指南</summary>

面向管理员与第三方应用，提供操作步骤、接入配置与调用示例。

#### 指南入口

| Document                               | Type  | Status  | Last verified | Next review | Notes                            |
| -------------------------------------- | ----- | ------- | ------------- | ----------- | -------------------------------- |
| [使用与接入指南入口](guides/README.md) | guide | Current | 2026-11-25    | 2026-12-25  | 按角色选择管理员操作与应用接入。 |

#### 管理员操作

| Document                        | Type  | Status  | Last verified | Next review | Notes                                        |
| ------------------------------- | ----- | ------- | ------------- | ----------- | -------------------------------------------- |
| [管理后台操作](guides/admin.md) | guide | Current | 2026-11-13    | 2026-12-13  | 管理账号、应用、准入、委托、会话及查询审计。 |

#### 第三方接入

| Document                                    | Type  | Status  | Last verified | Next review | Notes                                      |
| ------------------------------------------- | ----- | ------- | ------------- | ----------- | ------------------------------------------ |
| [OIDC 接入指南](guides/oidc.md)             | guide | Current | 2026-11-25    | 2026-12-25  | 端点、参数、示例、Scope、CORS 和退出。     |
| [Custom SSO 接入指南](guides/custom-sso.md) | guide | Current | 2026-11-25    | 2026-12-25  | 业务与托管接入、可信登录、示例和错误处理。 |
| [搜索接入](guides/search.md)                | guide | Current | 2026-11-25    | 2026-12-25  | 用户与组织查询示例、过滤条件及结果限制。   |
| [委托接入](guides/delegation.md)            | guide | Current | 2026-11-25    | 2026-12-25  | Client 范围、代办人解析和失败处理。        |
| [网关配置接入](guides/gateway.md)           | guide | Current | 2026-11-25    | 2026-12-25  | 凭据、YAML、调用步骤及未知结果处理。       |

</details>

### 发布与维护

从运维操作入口选择任务。各手册列出执行前提、完成标准和失败处理。

| Document                                                                                              | Type    | Status  | Last verified | Next review | Notes                                                           |
| ----------------------------------------------------------------------------------------------------- | ------- | ------- | ------------- | ----------- | --------------------------------------------------------------- |
| [运维操作入口](releases/README.md)<a name="runbook-operations"></a>                                   | runbook | Current | 2026-11-25    | 2026-12-25  | 任务导航、简短通用约定、独立迁移与历史版本入口。                |
| [网关管理](releases/apisix-gateway-release.md)<a name="runbook-gateway"></a>                          | runbook | Current | 2026-11-26    | 2026-12-26  | 首次配置、HTTP 发布、数据面检查和失败恢复。                     |
| [登录与会话](releases/authentication-and-session.md)<a name="runbook-authentication-and-session"></a> | runbook | Current | 2026-11-27    | 2026-12-27  | 密码配置、OIDC 双入口与密钥、会话清理和 Snapshot 恢复。         |
| [数据维护](releases/data-maintenance.md)<a name="runbook-data-maintenance"></a>                       | runbook | Current | 2026-11-27    | 2026-12-27  | Document、Subject Access 的两阶段修复、全量重建及完整核验。     |
| [部署与发布](releases/deployment.md)<a name="runbook-deployment"></a>                                 | runbook | Current | 2026-11-27    | 2026-12-27  | 首次部署、常规更新、任职有效期协调发布、一次性 Ops 制品与回退。 |
| [新空环境首次初始化](releases/initial-installation.md)                                                | runbook | Current | 2026-11-23    | 2026-12-23  | Ops 初始化、发布核验与托管环境验收。                            |
| [日志与排障](releases/observability-system-logs.md)<a name="runbook-observability"></a>               | runbook | Current | 2026-11-27    | 2026-12-27  | 日志栈、Grafana、Trace 关联、告警与采集恢复。                   |
