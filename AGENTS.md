# 仓库指引入口

本文件是 Agent 的仓库级导航入口，规范维护在 `docs/` 下（完整目录见[文档索引](docs/index.md)）。

## 阅读顺序

1. **事实与目标**：当前行为以实现、生效配置与可执行测试为最高依据，其次是现行维护文档，最后是历史线索；证据冲突时调查并上报。修改范围以用户授权与适用 Spec/ticket 为准。
2. **按需加载**：调查、设计或改动前读取下表全部命中项（跨边界叠加阅读，已读且未变的内容不重复加载）；首次落盘、实施、提交、推送、PR 交付、AFK 交接或子代理协作前，按[Agent 工作流指针](docs/agents/README.md)读取 `cyy1998/shgas-afk` 中的唯一权威指南。

| 任务触发条件                                                               | 必读文档                                                                                                                                  |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 跨 runtime 拓扑、入口、信任边界、数据权威、恢复责任或 vendored 禁改目录    | [系统架构视图](docs/engineering/system-architecture.md)                                                                                   |
| 理解业务语义、设计功能或修改业务规则                                       | 按[领域文档消费规则](docs/agents/domain.md)分层读取：[功能与业务规则](docs/features/README.md) → [GLOSSARY.md](GLOSSARY.md) → `docs/adr/` |
| 后端代码或配置、协议入口、composition、Admin 同对象写入与恢复、审计与日志  | [后端架构与实现约定](docs/engineering/backend-architecture.md)                                                                            |
| Admin/SSO 前端页面、请求、路由、权限展示与恢复                             | [前端架构](docs/engineering/frontend-architecture.md)                                                                                     |
| 共享包选址、package exports、DTO/schema 演进或数据库 schema/relations/迁移 | [共享契约与数据库](docs/engineering/contracts-and-database.md)（数据库改动按该文档使用 schema 相关 skill）                                |
| 新增/修改测试、验证节奏、运行命令与 CI 排查、测试收集/隔离、架构守卫       | [测试与验证](docs/engineering/testing.md)                                                                                                 |
| Gateway、Docker 配置，或部署、日志接入、数据维护、运维恢复                 | [系统架构视图](docs/engineering/system-architecture.md)与[运维操作入口](docs/releases/README.md)（执行命令前读完整适用手册）              |
| 修改文档、`AGENTS.md` 或 skill                                             | [文档索引的维护方式](docs/index.md#维护方式)（涉及的架构或领域规则仍按上表叠加）                                                          |

## Agent 交互与子代理协作

- 面向用户的回复默认使用自然、地道的中文；代码标识符、命令、文件路径、API 名称和引用源文本保持原语言。
- 当前环境具备子代理或任务委派能力时，允许并行开展只读代码调查、双轴评审或独立任务拆分，主会话负责整合与串行验证；通用角色与协作约定由[Agent 工作流指针](docs/agents/README.md)指向 `shgas-afk`（本仓角色参考位于 `.codex/agents/*.toml`）。

## Bun 测试硬约束

- 对数据库、Redis、HTTP、subprocess、readiness 等真实 I/O Promise，先用普通 `await` 完成（失败路径先捕获 rejection），再做同步断言；禁止使用 `await expect(...).resolves` / `.rejects` 或 async `toThrow`（规避 Bun 1.3.14 event loop 重入悬挂，详见[Bun 异步断言](docs/engineering/testing.md#bun-异步断言)）。

## 开发方法与 Issue 路由

- **统一工作流与三轨开发流**（分析设计 / `shgas-afk` 无人值守执行 / Fast Track 单会话直改）：唯一权威指南维护于 `cyy1998/shgas-afk`，本仓参数与读取方式见[Agent 工作流指针](docs/agents/README.md)。
- **操作硬护栏**：① 所有 `gh` 命令显式传入 `--repo cyy1998/shgas-iam`（严禁误发上游）；② 发布多票 `Spec`/`Ticket` 时先建原生任务图并推送分支，最后按**先全部子 `Ticket`、最后父 `Spec`** 顺序补打 `ready-for-agent`。
- 上游高频流程 skills 需用户点名后直接读取对应 `SKILL.md`：[`to-spec`](.agents/skills/to-spec/SKILL.md)、[`to-tickets`](.agents/skills/to-tickets/SKILL.md)、[`wayfinder`](.agents/skills/wayfinder/SKILL.md)、[`grill-with-docs`](.agents/skills/grill-with-docs/SKILL.md)、[`grill-me`](.agents/skills/grill-me/SKILL.md)、[`triage`](.agents/skills/triage/SKILL.md)；显式按需调用 [`implement`](.agents/skills/implement/SKILL.md)、[`code-review`](.agents/skills/code-review/SKILL.md)、[`implement-spec`](.agents/skills/implement-spec/SKILL.md)。文中 `Call the Skill tool with "<name>"` 等效于直接读取 `.agents/skills/<name>/SKILL.md`。

## Agent skills

### Issue tracker

跨会话 `Spec`、`Ticket`、`Standalone Issue` 与 wayfinding 记录存放在 `cyy1998/shgas-iam` GitHub Issues（`gh` CLI，`PRs as a request surface: no`）。操作规程指向 `shgas-afk`，见 [docs/agents/README.md](docs/agents/README.md)。

### Triage labels

采用上游 5 个 canonical triage labels 与 `shgas-afk` 默认控制标签（`type:spec`、`type:ticket`、`agent:light`、`agent:deep`、`needs-attention`、`wayfinder:*`）。准入规则指向 `shgas-afk`，见 [docs/agents/README.md](docs/agents/README.md)。

### Domain docs

单上下文（single-context）布局：根级 `GLOSSARY.md`、`docs/adr/` 与 `docs/features/`。See [docs/agents/domain.md](docs/agents/domain.md).
