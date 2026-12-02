# Agent 工作流指针与本仓参数

本仓的通用 Agent 开发流（三轨工作流、分支与 PR 交付、GitHub 议题与任务图、Triage/AFK 标签、Sandcastle AFK 交接与异常回流、只读调查与双轴评审协作）统一以独立仓库 [`cyy1998/shgas-afk`](https://github.com/cyy1998/shgas-afk/tree/main/docs/workflow) 的 `docs/workflow/` 为唯一权威，本仓不重复维护通用规程。

## 读取权威指南

交互式会话按需读取下表命中的子文档（优先读本机同级目录 `../shgas-afk/docs/workflow/<file>`；不可达时用 `gh api repos/cyy1998/shgas-afk/contents/docs/workflow/<file> --jq '.content | @base64d'` 或查阅远端链接）：

| 触发场景                                                                                    | 权威文档（`cyy1998/shgas-afk`）                                                                                             |
| :------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------- |
| 首次落盘、分支管理、提交、推送或手动 PR 交付                                                | [`docs/workflow/README.md`](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/README.md)                         |
| 创建/查询/关闭 Issue、父子与阻塞边、`/to-spec`、`/to-tickets`、`/triage`、`/wayfinder`      | [`docs/workflow/issue-tracker.md`](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/issue-tracker.md)           |
| Triage 标签映射、`Standalone Issue` / `Spec` 准入、`agent:*` 与 `needs-attention`           | [`docs/workflow/triage-labels.md`](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/triage-labels.md)           |
| 向 `shgas-afk` 交接 `Spec` / `Standalone Issue`、`linkedBranches` 或 `needs-attention` 回流 | [`docs/workflow/sandcastle-afk.md`](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/sandcastle-afk.md)         |
| 跨文件只读调查、深度反证、并发子代理与显式双轴代码评审                                      | [`docs/workflow/code-investigation.md`](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/code-investigation.md) |

> AFK 无特权单容器沙箱内仅挂载本仓工作树，不读取上述跨仓指针；沙箱阶段边界由 `shgas-afk` 控制面注入，本仓专属验证命令与隔离规则见[测试与验证](../engineering/testing.md#验证节奏)。

## 本仓本地参数

- **Forge 与仓库坐标**：GitHub，`cyy1998/shgas-iam`（默认远端 `origin`，若本地命名为 `github` 则按实际名传递），默认分支 `main`。
- **PRs as a request surface**：`no`（外部 PR 暂不纳入 `/triage` 队列）。
- **AFK 薄接入契约**：[`.sandcastle/repo.yaml`](../../.sandcastle/repo.yaml)（架构决策见 [ADR-0061](../adr/0061-delegate-afk-orchestration-to-shgas-afk-thin-contract.md)）。控制面对本仓保持 `draftPr: false`（代码变更的 Draft PR 会被远端 `ci-gate` 拒绝）；标签与默认约定一致，无仓级覆写。
- **角色参考文件**：`.codex/agents/*.toml` 维护 7 个角色提示与推理档位参考（`code-researcher`、`deep-researcher`、`standards-reviewer`、`spec-reviewer`、`implementer-light`、`implementer-standard`、`implementer-deep`）。
- **本仓领域文档**：单上下文布局，见[领域文档消费规则](domain.md)。
- **本仓验证节奏**：见[测试与验证](../engineering/testing.md#验证节奏)。

## 操作硬护栏（本地兜底）

1. 所有 `gh` 命令显式传入 `--repo cyy1998/shgas-iam`，严禁误发至 `mattpocock/skills` 等上游仓库。
2. 发布多票 `Spec` 与 `Ticket` 时，先建完原生父子/阻塞关系并推送候选 `Integration Branch`（如有），最后按**先全部子 `Ticket`、最后父 `Spec`** 顺序补打 `ready-for-agent`，避免常驻 `shgas-afk` 抢跑未完成任务图。
