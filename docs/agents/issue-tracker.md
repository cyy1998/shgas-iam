# GitHub 议题跟踪（Issue tracker: GitHub）

本仓库新建的 spec、implementation ticket 与 wayfinding 记录存放在 [`cyy1998/shgas-iam`](https://github.com/cyy1998/shgas-iam) 的 GitHub Issues 中（默认远端 `origin`，若本地命名为 `github` 则按实际名传递）。

## 操作与工具约定

- **仓库靶标与正文安全**：所有 `gh` 命令必须显式传入 `--repo cyy1998/shgas-iam`（严禁向 `mattpocock/skills` 等上游仓库提 issue）；多行 Markdown 正文优先用 `--body-file <path>` 避免 shell quoting 改写。
- **原生父子与阻塞边**：优先用 GitHub 原生关系 `gh issue create --parent <parent> --blocked-by <n>,<n>` 或 `gh issue edit <n> --add-sub-issue` / `--add-blocked-by`（`gh` 2.94+）。旧版 `gh` 走 REST API 时须传 numeric **database id**（`gh api repos/cyy1998/shgas-iam/issues/<n> --jq .id`，非 `#number` 或 `node_id`）；原生产物不可用时才回退到正文首部 `Part of #<parent>` / `Blocked by: #<n>`。
- **统计未关闭 blocker**：`gh issue view --json blockedBy` 会包含已关闭项；直接查未关闭数用 `gh api repos/cyy1998/shgas-iam/issues/<n> --jq .issue_dependencies_summary.blocked_by`（`0` 表示可启动）。
- **关闭前先评论**：先执行 `gh issue comment`，再执行 `gh issue close`（对已关闭 issue 执行 `gh issue close --comment` 会静默丢弃评论且返回退出码 `0`）。

标签字符串与互斥规则见 [Triage Labels](triage-labels.md)。

## Pull requests as a triage surface

**PRs as a request surface: no.**（如未来将外部 PR 纳入 `/triage` 队列，再改为 `yes` 并补充 `gh pr` 对应操作。）

GitHub Issues 与 PR 共用编号空间；遇到裸 `#42` 时先查 `gh pr view 42 --repo cyy1998/shgas-iam`，非 PR 再查 `gh issue view 42`。

## When a skill says "publish to the issue tracker"

创建 GitHub Issue，并把 issue 本身作为跨会话外置记忆（评论只追加关键决策、验证摘要、评审结果和下一安全动作，不复制整份正文）：

- `/to-spec` 发布父 Spec，先仅应用 `type:spec`（**覆盖上游 skill 建完即贴 `ready-for-agent` 的默认行为**，避免常驻 `shgas-afk` 抢跑空 Spec）；正文保存范围、设计与测试决策，跨会话恢复记录目标分支、功能分支、基线与上下文链接。
- `/to-tickets` 按 blockers-first 顺序创建独立实施票，先仅应用 `type:ticket`（按需加互斥的 `agent:light` / `agent:deep`）并挂好原生 `--parent` 与 `--blocked-by`。
- 待任务图、`linkedBranches` 与远端推送及轻量门禁全部完成后，按**先全部子票、最后父 Spec**的顺序补打 `ready-for-agent`（见[设计与执行交接](sandcastle-afk.md#设计与执行交接)）。
- 交付前保持关联 tickets 与父 Spec 为 `open`，在 PR 正文逐行附加 `Closes #<number>`，由 GitHub 合入 PR 时自动关票。

### Spec 任务图

有父 Spec 的实施票通过 GitHub 原生 `--parent` 与 `--blocked-by` 挂接任务图。**机器调度（Sandcastle AFK）仅以原生父子与阻塞关系为准**，正文引用仅供阅读；原生 API 不可用时报告阻塞。标签互斥与执行档位见 [Triage Labels](triage-labels.md#spec-与实施票类型)。

## Sandcastle AFK 交接

设计产物需落在候选集成分支时，优先在建完父 Spec（未打 `ready-for-agent`）后执行 `gh issue develop <spec> --repo cyy1998/shgas-iam --name feat/<slug> --checkout`，提交设计产物并推送到远端；若设计分支已推送到远端，则改用 `--base <pushed-branch> --name feat/<integration>` 派生关联分支。完整交接顺序、门禁与异常回流见[设计与执行交接](sandcastle-afk.md#设计与执行交接)。

## When a skill says "fetch the relevant ticket"

运行 `gh issue view <number> --repo cyy1998/shgas-iam --comments`，并同步读取其引用的父 Spec、blocker issues 及标签。

## Wayfinding operations

供 `/wayfinder` 使用（单个 map issue + 多个 child issues）：

- **Map**：带 `wayfinder:map` 标签的单 issue，正文维护 Notes、Decisions so far、Fog。
- **Child ticket**：用 GitHub sub-issue 挂到 map 并加 `wayfinder:<research|prototype|grilling|task>`（无 sub-issues 时加入 map task list 并在首行写 `Part of #<map>`）。
- **Blocking**：复用上文原生阻塞边约定；全部 blocker 关闭方视为解阻。
- **Frontier**：按 map 顺序查看 open children，过滤掉仍有 open blocker（见上文 `issue_dependencies_summary.blocked_by`）或已有 assignee 的项，首个命中即为前沿。
- **Claim**：`gh issue edit <n> --repo cyy1998/shgas-iam --add-assignee '@me'`（作为会话首次写操作）。
- **Resolve**：先评论答案、再关闭 child，最后在 map 的 Decisions so far 追加摘要与上下文链接。
