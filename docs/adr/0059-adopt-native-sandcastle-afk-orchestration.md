---
status: superseded
superseded-by: ADR-0061
---

# 采用原生 Sandcastle SDK 构建单目录 AFK 编排

> 已由 [ADR-0061](0061-delegate-afk-orchestration-to-shgas-afk-thin-contract.md) 取代：AFK 编排引擎与宿主机运行态已迁出至独立多仓库服务 `shgas-afk`，本仓仅保留 `.sandcastle/repo.yaml` 等薄接入契约。

在纯 Linux 运行面下，采用零补丁上游 `@ai-hero/sandcastle`（`>= 0.14.0`）与原生 `docker()` 沙箱，将 AFK 编排收拢在单目录 `.sandcastle/` 内，以 **Git 与 GitHub 作为仅有的两个持久事实来源**（取代早期通过 GitHub Projects `Status` 同步进度、要求本地调用分支严格对齐远端及按 PR `mergeCommit` 校验外部前置的方案；改用 `needs-attention` 标签评论、`origin/<base>` + `merge-base` 动态基线与 `CLOSED` 外部前置判定）。交接门禁见[交接流程](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/issues-and-afk.md)（原宿主机运维手册 `.sandcastle/README.md` 已随 ADR-0061 移除）。

## 核心取舍

- **单目录免构建分层**：`.sandcastle/` 按编排（`afk.ts`）、仓库无关 GitHub/Git 层（`github.ts`、`git.ts`）与本仓装配（`session.ts`、`run.mts`、`smoke.mts`）组织，相比独立 workspace package 省去构建步骤且不耦合业务代码。
- **宿主独占工作树 + 票级并行 + 按需 Merger**：宿主用 `git worktree` 管理 Spec/票工作树（SDK 固定 `branchStrategy: { type: "head" }`），不读写本地当前 checkout；并行实施聚焦验证，主循环串行 `git merge --no-ff` 并写入 `Sandcastle-Ticket: #<N>` trailer，仅真实冲突时启动至多 1 次 Merger Agent。代价是维护票级工作树与 Merger，换取独立切片并行吞吐与基于 Git 合并历史的断点续接。
- **无特权隔离与凭据不出宿主**：可写沙箱采用 [ADR-0060](0060-unify-test-architecture-sandbox-and-ci-gate.md) 无特权单容器（无 `docker.sock`、无 `--network=host`），GitHub 写凭据仅留宿主（预检拒绝 `.sandcastle/.env` 中的 `GH_TOKEN`/`GITHUB_TOKEN` 与 `.git/config` 内嵌凭据）；双轴评审用独立只读容器（工作树与 `.git` 只读、不挂缓存）；Codex 关闭 `captureSessions` 并单向只读复制 `auth.json`。根脚本外层用 `flock -n .sandcastle/runner.lock` 保证单实例互斥。
- **AFK 止于 PR 交付**：集中修复与推前轻量验证后，非强制推送精确 SHA 并幂等创建/复用 PR（附 `Closes #<N>`），随后移除 `ready-for-agent` 并收尾；下线 AFK 侧远端 CI 自动修红闭环，合入资格由 GitHub Actions `ci-gate` 与人工审阅决定。
- **窄范围常驻单测例外**：在 [ADR-0060](0060-unify-test-architecture-sandbox-and-ci-gate.md) 根工具链一次性验证原则下，为 `.sandcastle/__tests__/boundaries.test.ts` 保留窄范围常驻单测（纳入 `pnpm test:unit`），配合 `pnpm sandcastle:smoke` 实测无特权 Docker 沙箱。
