# 仓库指引入口

本文件是 Antigravity、Codex 及其他 Agent 的仓库级导航入口，规范维护在 `docs/` 下（完整目录见[文档索引](docs/index.md)）。

## 阅读顺序

1. **事实与目标**：当前行为以实现、生效配置与可执行测试为最高依据，其次是现行维护文档，最后是历史线索；证据冲突时调查并上报。修改范围以用户授权与适用 Spec/ticket 为准。
2. **按需加载**：调查、设计或改动前读取下表全部命中项（跨边界叠加阅读，已读且未变的内容不重复加载）；首次落盘、实施、提交、推送、PR 交付或发布前，必读[工作流补充](docs/agents/workflow.md)。

| 任务触发条件                                                               | 必读文档                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 跨 runtime 拓扑、入口、信任边界、数据权威、恢复责任或 vendored 禁改目录    | [系统架构视图](docs/engineering/system-architecture.md)                                                                                                                                                                                                                                  |
| 理解业务语义、设计功能或修改业务规则                                       | 先读对应主题的[功能与业务规则](docs/features/README.md)，命名存疑时查 [GLOSSARY.md](GLOSSARY.md)，调整既有约束或边界时再查对应 `docs/adr/`（见[架构决策](docs/index.md#架构决策)）；产出与已接受 ADR 冲突时须显式标出：`> Contradicts ADR-NNNN (<title>) — but worth reopening because…` |
| 后端代码或配置、协议入口、composition、Admin 同对象写入与恢复、审计与日志  | [后端架构与实现约定](docs/engineering/backend-architecture.md)                                                                                                                                                                                                                           |
| Admin/SSO 前端页面、请求、路由、权限展示与恢复                             | [前端架构](docs/engineering/frontend-architecture.md)                                                                                                                                                                                                                                    |
| 共享包选址、package exports、DTO/schema 演进或数据库 schema/relations/迁移 | [共享契约与数据库](docs/engineering/contracts-and-database.md)（数据库改动按该文档使用 schema 相关 skill）                                                                                                                                                                               |
| 新增/修改测试、运行命令与 CI 排查、测试收集/隔离、架构守卫                 | [测试与验证](docs/engineering/testing.md)                                                                                                                                                                                                                                                |
| Gateway、Docker、observability 配置，或部署、数据维护、运维恢复            | [系统架构视图](docs/engineering/system-architecture.md)与[运维操作入口](docs/releases/README.md)（执行命令前读完整适用手册）                                                                                                                                                             |
| 修改文档、`AGENTS.md` 或 skill                                             | [文档索引的维护方式](docs/index.md#维护方式)（涉及的架构或领域规则仍按上表叠加）                                                                                                                                                                                                         |

## Agent 交互与双引擎编排

- 面向用户的回复默认使用自然、地道的中文；代码标识符、命令、文件路径、API 名称和引用源文本保持原语言。
- 本仓库授权在 T3 Code 下由 Antigravity 与 Codex 使用原生子代理及 `delegate_task` 并行调查或拆分任务，主代理负责整合与串行验证；角色、模型及评审编排见[代码调查与双引擎编排](docs/agents/code-investigation.md)。

## Bun 测试硬约束

- 对数据库、Redis、HTTP、subprocess、readiness 等真实 I/O Promise，先用普通 `await` 完成（失败路径先捕获 rejection），再做同步断言；禁止使用 `await expect(...).resolves` / `.rejects` 或 async `toThrow`（规避 Bun 1.3.14 event loop 重入悬挂，详见[Bun 异步断言](docs/engineering/testing.md#bun-异步断言)）。

## 开发方法与 Issue 路由

- **三轨开发流**（详见[工作流补充](docs/agents/workflow.md)）：
  - **分析与设计（T3 Code）**：调查、澄清、落盘设计与发布 Spec/tickets；交接 AFK 前读[设计与执行交接](docs/agents/sandcastle-afk.md#设计与执行交接)。
  - **完整 Spec 执行**：默认交由[Sandcastle AFK](docs/agents/sandcastle-afk.md)；仅用户明确指定时手动运行 [`implement-spec`](.agents/skills/implement-spec/SKILL.md)。
  - **轻量直改与异常介入（Fast Track）**：T3 Code 单会话完成并按 `$pr` 创建 PR 交付；显式调用 [`implement`](.agents/skills/implement/SKILL.md) 时走其 TDD 与双轴评审流程。
- 上游高频流程 skills 需用户点名后直接读取对应 `SKILL.md`：[`to-spec`](.agents/skills/to-spec/SKILL.md)、[`to-tickets`](.agents/skills/to-tickets/SKILL.md)、[`wayfinder`](.agents/skills/wayfinder/SKILL.md)、[`grill-with-docs`](.agents/skills/grill-with-docs/SKILL.md)、[`grill-me`](.agents/skills/grill-me/SKILL.md)、[`triage`](.agents/skills/triage/SKILL.md)；文中 `Call the Skill tool with "<name>"` 等效于直接读取 `.agents/skills/<name>/SKILL.md`。
- 跨会话 Spec/tickets 存放在 `cyy1998/shgas-iam` GitHub Issues：操作 issue、设置标签、triage 或恢复工作前读[GitHub 议题跟踪](docs/agents/issue-tracker.md)。
