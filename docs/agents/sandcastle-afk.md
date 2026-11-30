# Sandcastle AFK 工作流

本页说明设计交接、授权范围与异常回流。AFK 编排与宿主机守护进程由独立多仓库服务 `shgas-afk` 托管运行，本仓仅维护 [`.sandcastle/repo.yaml`](../../.sandcastle/repo.yaml)（含 `Dockerfile`、`start-test-infra.sh`、`prompts/` 与 `.codex/agents/`）薄接入契约，架构决策见 [ADR-0061](../adr/0061-delegate-afk-orchestration-to-shgas-afk-thin-contract.md)。

## 设计与执行交接

完成分析设计、准备为 Spec 与 tickets 标记 `ready-for-agent` 交接给 AFK 前，按顺序核对：

1. **`ready-for-agent` 轻量门禁**：启动独立只读子代理（优先高推理或异构模型，见[角色职责与评审协作](code-investigation.md#角色职责与评审协作)；无子代理能力时另起干净会话或逐项独立核验）核查 4 项：
   - 每张 ticket 验收条件客观可测，明确测试 seam、验证层级与实施档位（`agent:light` / `agent:deep`，缺省 `standard`，两者互斥）；
   - GitHub 原生父子关系（`--parent`）与阻塞边（`--blocked-by`）完整、无环且覆盖全部前置依赖；
   - 阻塞实现的 `ADR`、`GLOSSARY.md` 与设计决策均已提交到候选集成分支；
   - 集成分支满足下方 `linkedBranches` 契约。
2. **`linkedBranches` 分支契约**：设计阶段已有包含设计产物的分支时，建完 Spec 后执行 `gh issue develop <spec> --name feat/<slug>` 关联到 Development 栏（交接前确保本地外部 worktree 未检出该分支）。未关联时 AFK 默认使用 `sandcastle/spec-<N>`；关联多个分支或关联 `main`/基线分支会报错暂停。`shgas-afk` 在独立托管克隆中直接拉取远端基线，不读写也不改动开发者本地当前 checkout。
3. **`needs-attention` 异常回流**：Spec 暂停时 `shgas-afk` 保留托管工作树与分支，打上 `needs-attention` 并评论失败阶段与原因。切回交互式会话后核对暂停评论与 `git log --first-parent`（复杂根因交给深度只读调查），解除阻塞并移除 `needs-attention` 后由 `shgas-afk` 自动巡检（或经 `shgas-afk ctl trigger` / Web 控制台触发）续接，或经用户确认在当前单会话按[完成与 PR 交付](workflow.md#完成与-pr-交付)收尾。

## 授权、安全边界与验证

- **授权范围**：维护者在独立 `shgas-afk` 服务中启用本仓或显式触发（`shgas-afk ctl trigger` / Web 控制台）即授权处理 `ready-for-agent` backlog（或指定 `--spec <N>`）、非强制推送精确 Spec 集成分支 SHA、幂等创建或复用 PR（附 `Closes #<number>`）并维护 `needs-attention` / `ready-for-agent` 标签；**不包含**合入目标分支、手动关闭 issues 或部署。
- **沙箱边界**：容器内无特权、无 `docker.sock`、无 `--network=host`，严禁容器内推送分支、建 PR、改 issue 或部署；只读双轴评审使用独立只读容器（工作树与 `.git` 只读、不挂缓存或测试端点）。全部 Forge/Git 写凭据仅留 `shgas-afk` 宿主机控制面，所有执行控制资产（`.sandcastle/repo.yaml`、`Dockerfile`、`start-test-infra.sh`、`prompts/`、`.codex/agents/`）仅从受信任远端基线分支读取。
- **验证约束**：票级并行实施与按需 Merger 仅运行受影响范围的聚焦测试（相关 workspace Unit、typecheck、适用文档检查、定向 `pnpm test:integration` 与 `git diff --check`），**禁止**跑全仓 `pnpm verify`、全量 Integration 或 `pnpm test:e2e`；集中 `repair-and-verify` 在干净候选上运行 `pnpm check`、相关定向 Unit/Integration 与 `git diff --check`（不在无特权沙箱内跑 E2E）。最终合入资格由远端 GitHub Actions `ci-gate` 裁定。
