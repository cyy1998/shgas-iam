# Sandcastle AFK 工作流

本页说明设计交接、授权范围与异常回流。AFK 编排与宿主机守护进程由独立多仓库服务 `shgas-afk` 托管运行，本仓仅维护 [`.sandcastle/repo.yaml`](../../.sandcastle/repo.yaml)（含 `Dockerfile`、`start-test-infra.sh`、`prompts/` 与 `.codex/agents/`）薄接入契约，架构决策见 [ADR-0061](../adr/0061-delegate-afk-orchestration-to-shgas-afk-thin-contract.md)。

## 设计与执行交接

完成分析设计、准备将 Spec 与 tickets 交接给常驻 `shgas-afk` 前，**严格按以下顺序操作**（避免常驻轮询抢跑未完成的 Spec）：

1. **先建图、暂不打 `ready-for-agent`**：`/to-spec` 发布父 Spec 时仅应用 `type:spec`；`/to-tickets` 按 blockers-first 顺序创建子票时仅应用 `type:ticket`（按需加互斥的 `agent:light` / `agent:deep`，缺省 `standard`）并建立原生 `--parent` 与 `--blocked-by`。在全部前置步骤与门禁通过前，**不得提前给父 Spec 添加 `ready-for-agent`**。
2. **`linkedBranches` 分支契约与远端推送**：设计阶段需复用包含设计产物（`ADR`、`GLOSSARY.md` 等）的分支时，因 `gh issue develop` 会在 GitHub 远端新建分支并关联，按以下二选一执行：
   - **推荐（先建 Spec 再落盘）**：创建父 Spec（未打 `ready-for-agent`）后执行 `gh issue develop <spec> --repo cyy1998/shgas-iam --name feat/<slug> --checkout`，在该分支提交设计产物并 `git push -u origin feat/<slug>`；
   - **已有已推送设计分支**：若设计提交已在远端分支 `feat/<design>`，执行 `gh issue develop <spec> --repo cyy1998/shgas-iam --base feat/<design> --name feat/<integration>` 派生关联分支（或先通过 PR 将纯设计文档合入 `main`）。

   未关联分支时 AFK 默认从远端基线新建 `sandcastle/spec-<N>`；关联多个分支、关联 `main`/基线分支或关联分支未推送到远端均会报错暂停。`shgas-afk` 在独立托管克隆中直接拉取远端基线与关联分支，不读写也不改动开发者本地当前 checkout。

3. **`ready-for-agent` 轻量门禁**：启动独立只读子代理（优先高推理或异构模型，见[角色职责与评审协作](code-investigation.md#角色职责与评审协作)；无子代理能力时另起干净会话或逐项独立核验）核查 4 项：
   - 每张 ticket 验收条件客观可测，明确测试 seam、验证层级与实施档位（`agent:light` / `agent:deep`，缺省 `standard`，两者互斥）；
   - GitHub 原生父子关系（`--parent`）与阻塞边（`--blocked-by`）完整、无环且覆盖全部前置依赖；
   - 阻塞实现的 `ADR`、`GLOSSARY.md` 与设计决策均已提交并推送到候选集成分支；若实现依赖修改受信任基线控制资产（`.sandcastle/repo.yaml`、`Dockerfile`、`prompts/`、`.codex/agents/`），须先合入远端基线分支；
   - 集成分支满足上方 `linkedBranches` 契约且远端存在对应最新提交。
4. **原子放行打标顺序**：轻量门禁全部通过后，先为全部子票添加 `ready-for-agent`，**最后一步**再为父 Spec 添加 `ready-for-agent`（父 Spec 的 `type:spec` + `ready-for-agent` 是 `shgas-afk` 轮询派发的总开关）。
5. **`needs-attention` 异常回流**：Spec 暂停时 `shgas-afk` 保留托管工作树与分支（尚未推送远端），打上 `needs-attention` 并评论失败阶段与原因。切回交互式会话后核对暂停评论，并通过 `shgas-afk export-branch --repo <repoId> --spec <N> --to <local-repo>` 将托管分支导出到本地后查看 `git log --first-parent`（复杂根因交给深度只读调查）：
   - **仅调整 Issue/Ticket 或标签（不向集成分支推新提交）**：解除阻塞并移除 `needs-attention` 后，由 `shgas-afk` 自动巡检（或经 `shgas-afk ctl trigger --repo <repoId> [--spec <N>]` / Web 控制台触发）续接；
   - **需在本地修改并提交代码**：因 `Managed Clone` 不会自动快进已有本地分支（直接推送远端再续跑会触发“本地分支未包含远端最新提交”暂停），经用户确认后在当前单会话按[完成与 PR 交付](workflow.md#完成与-pr-交付)推 PR 收尾（或先显式同步托管克隆后再移除 `needs-attention` 续跑）。

## 授权、安全边界与验证

- **授权范围**：维护者在独立 `shgas-afk` 服务中启用本仓或显式触发（`shgas-afk ctl trigger --repo <repoId> [--spec <N>]` / Web 控制台，指定 `--spec` 时须同时传入 `--repo`）即授权处理 `ready-for-agent` backlog、非强制推送精确 Spec 集成分支 SHA、幂等创建或复用 PR（附 `Closes #<number>`）并维护 `needs-attention` / `ready-for-agent` 标签；**不包含**合入目标分支、手动关闭 issues 或部署。控制面对本仓应保持 `draftPr: false`（代码变更的 Draft PR 会被远端 `ci-gate` 拒绝）；若分支上已存在 Open PR，复用时仅补齐缺失的 `Closes #<number>`，不会覆盖既有 PR 正文。
- **沙箱边界**：容器内无特权、无 `docker.sock`、无 `--network=host`，严禁容器内推送分支、建 PR、改 issue 或部署；只读双轴评审使用独立只读容器（工作树与 `.git` 只读、不挂缓存或测试端点）。全部 Forge/Git 写凭据仅留 `shgas-afk` 宿主机控制面；`.sandcastle/repo.yaml`、`Dockerfile`、`prompts/` 与 `.codex/agents/` 仅从受信任远端基线分支读取（`onSandboxReady` 命令列表同样来自受信任基线的 `repo.yaml`，其中 `bash .sandcastle/start-test-infra.sh` 在容器内挂载的候选工作树中执行）。
- **验证约束**：票级并行实施与按需 Merger 仅运行受影响范围的聚焦测试（相关 workspace Unit、typecheck、适用文档检查、定向 `pnpm test:integration` 与 `git diff --check`），**禁止**跑全仓 `pnpm verify`、全量 Integration 或 `pnpm test:e2e`；集中 `repair-and-verify` 在干净候选上运行 `pnpm check`、相关定向 Unit/Integration 与 `git diff --check`（不在无特权沙箱内跑 E2E）。最终合入资格由远端 GitHub Actions `ci-gate` 裁定。
