# 仓库指引入口

本文件是 Agent 的仓库级导航入口，规范维护在 `docs/` 下（完整目录见[文档索引](docs/index.md)）。

## 阅读顺序

1. **事实与目标**：当前行为以实现、生效配置与可执行测试为最高依据，其次是现行维护文档，最后是历史线索；证据冲突时调查并上报。修改范围以用户授权与适用 Spec/ticket 为准。
2. **按需加载**：调查、设计或改动前读取下表命中项（跨边界叠加阅读，已读且未变的内容不重复加载）；涉及落盘、分支、Issue、AFK 交接、PR 交付或子代理协作时，见下方[工作流与 Issue 路由](#工作流与-issue-路由)。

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

## 交互与测试硬约束

- **语言**：面向用户的回复默认使用自然、地道的中文；代码标识符、命令、文件路径、API 名称和引用源文本保持原语言。
- **Bun 异步断言**：对数据库、Redis、HTTP、subprocess、readiness 等真实 I/O Promise，先用普通 `await` 完成（失败路径先捕获 rejection），再做同步断言；禁止使用 `await expect(...).resolves` / `.rejects` 或 async `toThrow`（规避 Bun 1.3.14 event loop 重入悬挂，详见[Bun 异步断言](docs/engineering/testing.md#bun-异步断言)）。

## 工作流与 Issue 路由

通用开发流（选型、分支与 PR 交付、Issue/标签、AFK 交接与回流、子代理协作）唯一权威在 [`cyy1998/shgas-afk`](https://github.com/cyy1998/shgas-afk/tree/main/docs/workflow) 的 `docs/workflow/`（优先读本机同级 `../shgas-afk/docs/workflow/<file>`，否则执行 `gh api repos/cyy1998/shgas-afk/contents/docs/workflow/<file> --jq '.content | @base64d'`）：

- 选型、落盘、分支、手动 PR 交付 → [`README.md`](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/README.md)
- Issue、标签、`/to-spec`、`/to-tickets`、`/triage`、`/wayfinder`、AFK 交接/回流 → [`issues-and-afk.md`](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/issues-and-afk.md)
- 跨文件调查、深度反证、子代理与双轴评审 → [`collaboration.md`](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/collaboration.md)

**本仓参数**：

- **Issue tracker**：GitHub `cyy1998/shgas-iam` · 默认分支 `main` · `PRs as a request surface: no`
- **Triage labels**：与 `shgas-afk` 默认约定一致（无仓级覆写）
- **AFK 与本地验证**：契约 [`.sandcastle/repo.yaml`](.sandcastle/repo.yaml)（控制面保持 `draftPr: false`，角色参考 `.codex/agents/*.toml`）· 验证节奏见[测试与验证](docs/engineering/testing.md#验证节奏)
- **Domain docs**：单上下文布局（`GLOSSARY.md`、`docs/adr/`、`docs/features/`），见[领域文档消费规则](docs/agents/domain.md)
- **显式 Skills**：用户点名后直接读取 `.agents/skills/<name>/SKILL.md`（[`to-spec`](.agents/skills/to-spec/SKILL.md)、[`to-tickets`](.agents/skills/to-tickets/SKILL.md)、[`wayfinder`](.agents/skills/wayfinder/SKILL.md)、[`grill-with-docs`](.agents/skills/grill-with-docs/SKILL.md)、[`grill-me`](.agents/skills/grill-me/SKILL.md)、[`triage`](.agents/skills/triage/SKILL.md)、[`implement`](.agents/skills/implement/SKILL.md)、[`code-review`](.agents/skills/code-review/SKILL.md)、[`implement-spec`](.agents/skills/implement-spec/SKILL.md)）

**硬护栏**：① 所有 `gh` 命令显式传 `--repo cyy1998/shgas-iam`；② 发布多票 `Spec`/`Ticket` 时先建完原生任务图并推送分支，最后按**先全部子 `Ticket`、最后父 `Spec`** 顺序补打 `ready-for-agent`。
