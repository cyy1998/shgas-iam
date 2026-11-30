# GitHub 议题跟踪

本仓库新建的 spec、implementation ticket 与 wayfinding 记录存放在 [`cyy1998/shgas-iam`](https://github.com/cyy1998/shgas-iam) 的 GitHub Issues 中（默认远端 `origin`，若本地命名为 `github` 则按实际名传递）。所有 `gh` 命令必须显式传入 `--repo cyy1998/shgas-iam`，多行 Markdown 正文优先使用 `--body-file <path>` 避免 shell quoting 改写。

## T3 Code 工具与 Remote 约定

- **Issue 与任务图**：涉及 GitHub 原生父子关系（`--parent`）、阻塞边（`--blocked-by` / `--add-blocked-by`）及 REST API 的操作统一用 `gh` CLI。
- **T3 线程绑定**：在 T3 Code 会话中接手或新建 issue 后（含经 `gh` CLI 操作），补调 `link_issue` 关联当前线程。
- **PR 操作**：在 T3 Code 下优先使用 `pull_request_*`、`ci_logs`、`ci_rerun` 等内置工具。
- **Worktree 基线**：`t3_worktree_handoff` / `t3_thread_launch` 默认传 `baseRef: "origin/main"`（或 `"github/main"`）；基于本地分支时设 `startFromOrigin: false`。

## 标签约定

Skills 使用 5 种 canonical triage roles；本仓库保持原标签字符串，不得因远端暂时缺少标签而静默改用其他名称：

| Label             | 适用对象      | 含义                                                                               |
| ----------------- | ------------- | ---------------------------------------------------------------------------------- |
| `needs-triage`    | Issue         | 待维护者评估                                                                       |
| `needs-info`      | Issue         | 待提报者补充信息                                                                   |
| `ready-for-agent` | Spec / Ticket | 已完整明确，可供 AFK Agent 执行                                                    |
| `ready-for-human` | Issue         | 需人工实现                                                                         |
| `wontfix`         | Issue         | 不予处理                                                                           |
| `type:spec`       | Spec          | 完整需求（与 `type:ticket` 互斥）                                                  |
| `type:ticket`     | Ticket        | 有父 Spec 的实施票（与 `type:spec` 互斥）                                          |
| `agent:light`     | Ticket        | 设计期指定轻量实施档位，AFK 路由至 `implementer_light`（与 `agent:deep` 互斥）     |
| `agent:deep`      | Ticket        | 设计期指定深度实施档位，AFK 路由至 `implementer_deep`；未打档位标签默认 `standard` |
| `needs-attention` | Spec / Ticket | 标记需人工介入暂停的 Spec（亦用于软停止），或在 Ticket 上排除就绪派发              |

## Pull request 是否进入 triage

**PRs as a request surface: no.** GitHub Issues 与 PR 共用编号空间；遇到裸 `#42` 时先查 `gh pr view 42 --repo cyy1998/shgas-iam`，非 PR 再查 `gh issue view 42`。

## 当 skill 要求“publish to the issue tracker”

- `/to-spec` 发布父 Spec，应用 `type:spec` 与 `ready-for-agent`；正文保存范围、设计与测试决策，跨会话恢复记录目标分支、功能分支、基线与上下文链接。
- `/to-tickets` 按 blockers-first 顺序创建独立实施票，应用 `type:ticket`、`ready-for-agent`（按需加互斥的 `agent:light`/`agent:deep`），通过 `gh issue create --parent <spec> --blocked-by <numbers>`（或编辑 `--add-blocked-by`）建立原生父子与阻塞关系。**机器调度仅认原生父子与阻塞关系**，正文说明仅供阅读；原生 API 不可用时报告阻塞。
- 评论只追加重要决策、验证摘要、评审结果和下一安全动作，不复制整份正文。交付前关联 tickets 与父 Spec 保持 open，在 PR 正文逐行附加 `Closes #<number>` 由合入自动关票。

## Sandcastle AFK 交接

设计产物落在候选集成分支时，建完 Spec 后执行 `gh issue develop <spec> --name feat/<slug>` 将分支原生关联到 Spec 的 Development 栏（交接前确保本地外部 worktree 未检出该分支）。交接门禁与回流见[设计与执行交接](sandcastle-afk.md#设计与执行交接)。

## 当 skill 要求“fetch the relevant ticket”

运行 `gh issue view <number> --repo cyy1998/shgas-iam --comments`，并读取该 ticket 引用的父 Spec、blocker issues 及标签。

## Wayfinding operations

- **Map**：带 `wayfinder:map` 标签的单 issue，正文维护 Notes、Decisions so far、Fog。
- **Child ticket**：用 GitHub sub-issue 挂到 map 并加 `wayfinder:<research|prototype|grilling|task>`（无 sub-issues 时加进 map task list 并在首行写 `Part of #<map>`）。
- **Blocking**：优先原生 issue dependencies：`gh api --method POST repos/cyy1998/shgas-iam/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`，其中 `<blocker-db-id>` 必须是 `gh api repos/cyy1998/shgas-iam/issues/<number> --jq .id` 返回的数据库 ID（不是 issue number 或 `node_id`）；不可用时在首部写 `Blocked by: #<n>`。
- **Frontier / Claim / Resolve**：按 map 顺序取首个无 open blocker 且无 assignee 的 open child；认领用 `--add-assignee '@me'`（首次写操作）；解决时先评论答案、再关 child，最后在 map 的 Decisions so far 追加摘要与链接。
