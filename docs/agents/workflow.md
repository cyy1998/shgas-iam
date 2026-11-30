# 开发工作流补充

本仓库采用**分析设计与执行交付分离**的三轨开发流（采用 `mattpocock/skills` 白名单薄适配，放弃累计 capability-spec 与本地交付状态机，跨会话依赖 GitHub Issues、Git 提交、执行证据与独立评审追溯）：

- **Stage 1：分析与设计（交互式会话）** 由任意交互式 Agent 协助完成只读调查、澄清、原型、在候选集成分支落盘设计产物并发布带原生任务图的 Spec/tickets（见[设计与执行交接](sandcastle-afk.md#设计与执行交接)）。
- **Stage 2：执行与交付（Sandcastle AFK）** 由独立 `shgas-afk` 服务消费本仓 [`.sandcastle/repo.yaml`](../../.sandcastle/repo.yaml) 薄接入契约，负责完整 Spec 的无人值守实施、双轴只读评审、推前轻量验证与 PR 交付（见[AFK 工作流](sandcastle-afk.md)）。
- **Fast Track：轻量直改与异常介入（单会话）** 由任意交互式 Agent 在单会话内负责小型明确改动、文档/配置修改、紧急 bugfix、UI 微调与 AFK 暂停后排障，直接完成实施、验证与 PR 交付。

需额外流程时由用户显式调用 [`implement`](../../.agents/skills/implement/SKILL.md)、[`code-review`](../../.agents/skills/code-review/SKILL.md) 或 [`implement-spec`](../../.agents/skills/implement-spec/SKILL.md)。代码调查与子代理协作见[代码调查与子代理协作](code-investigation.md)，议题跟踪见[GitHub 议题跟踪](issue-tracker.md)，标签约定见[Triage Labels](triage-labels.md)。

## 授权与分支

- **按授权推进**：在已授权范围内连续推进；要求设计或拆票时止于设计落盘与发票；范围扩大、冲突或关键设计未定时先澄清。
- **候选集成分支**：设计产物（ADR、`GLOSSARY.md` 等）直接提交在候选集成分支（优先复用已有/指定分支，否则用 `feat/<slug>`），随实现一起经 PR 合入。跨会话恢复保留未知改动，覆盖前先解决重叠。
- **只读主分支与交付确认**：所有交付均经 GitHub PR 合入，保持本地 `main` 只读、不本地 `git merge --squash`、不强推；合入 PR、手动关票与部署须由维护者另行授权或在 GitHub 完成。手动单会话推送并建 PR 前提出一次交付确认（用户本次已明示建 PR 则直接执行）；AFK 授权在独立 `shgas-afk` 服务启用本仓或显式触发时统一授予。

## 验证节奏

命令与隔离细节见[测试与验证](../engineering/testing.md)。

- **分级门禁**：合入 `main` 的唯一权威门禁是远端 GitHub Actions `ci-gate`。
  - 仅属 `docs-only` 范围的改动：本地跑 `pnpm check:docs` 与 `git diff --check`（或 `pnpm check`）；交接 AFK 的设计文档提交同此标准。
  - 常规代码/配置改动：实施中跑受影响 workspace 的 Unit、typecheck 与定向 `pnpm test:integration`；手动交付前完成 `pnpm check`、`pnpm test:unit` 与受影响范围 `pnpm test:integration`（或 `pnpm verify`），跨服务旅程、Dockerfile 或网关改动按需补跑 `pnpm test:e2e`。
- **同宿主串行**：共享宿主机本地 `iam-test-infra` 端点的交互会话与 worktree 须串行执行 `pnpm verify`、全量 `pnpm test:integration` 与 `pnpm test:e2e`，待上一轮退出并清理资源后再启下一轮（`shgas-afk` 在无特权单容器内独立启动测试栈，不占宿主机测试端口，由其全局并发槽位 `maxConcurrentSandboxes` 控制）。
- **证据复用与基线失败**：同一候选 SHA 在依赖、配置与环境未变时，可复用已通过结果，仅补跑缺失或失效项；后续改动须重评有效范围。最终证据记录候选 SHA、命令、范围、结果与未执行项。认定基线失败须在固定基线与可比环境复现举证并经维护者接受。

## 完成与 PR 交付

手动单会话与 AFK 异常人工收尾均通过 GitHub PR 交付（关联 tickets 与父 Spec 合并前保持 open，PR 正文逐行附加 `Closes #<number>` 自动关票）。确认交付范围（feature、Spec/tickets、分支、目标分支与固定候选 SHA）后连续执行：

1. **核对基线**：`git fetch <remote> <target>`；若远端目标分支前进并引起冲突或影响验收，先整合基线、复审并重跑失效验证。
2. **非强制推送**：`git push -u <remote> <branch>`（远端同名分支非当前候选祖先时立即停止，绝不强推），核验工作区干净且远端 SHA 精确等于候选。
3. **创建或复用 PR**：使用当前环境可用的 PR 工具（宿主内置 PR 工具或 `gh pr create`）按 [`$pr`](../../.agents/skills/pr/SKILL.md) 与 [`GLOSSARY.md`](../../GLOSSARY.md) 起草正文（`## Summary`、`## Evidence`、`## Merge Danger` 与 `Closes #<number>`），创建 Ready for Review PR（用户指定时 Draft；同分支同 `HEAD` 幂等复用）。
4. **更新议题**：有关联 Spec/tickets 时评论 PR 链接与验证摘要并移除 `ready-for-agent`（若属 AFK 暂停转人工收尾，一并移除 `needs-attention`）。失败时保留分支与进度并报告恢复点。
