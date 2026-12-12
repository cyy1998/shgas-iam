---
status: accepted
---

# 将 AFK 编排迁出至独立 `shgas-afk` 服务并收敛为薄接入契约

取代 [ADR-0059](0059-adopt-native-sandcastle-afk-orchestration.md)。将 Sandcastle AFK 编排引擎、多仓后台守护进程、宿主机工作区/缓存/日志管理及本地可观测性控制台迁出至独立服务 `shgas-afk`，本仓仅保留声明式薄接入契约。设计交接与异常回流见[交接流程](https://github.com/cyy1998/shgas-afk/blob/main/docs/workflow/issues-and-afk.md)（唯一权威维护于 `shgas-afk`），薄接入配置见 [`.sandcastle/repo.yaml`](../../.sandcastle/repo.yaml)。

## 核心取舍

- **业务仓库与编排引擎彻底解耦**：移除本仓 `.sandcastle/` 下的编排源码（`afk.ts`、`git.ts`、`github.ts`、`session.ts`、`run.mts`、`smoke.mts`）、旧单测与本地运行配置，同时移除根 `package.json` 的 `@ai-hero/sandcastle` / `smol-toml` 依赖与 `sandcastle*` 脚本，同步取消 [ADR-0060](0060-unify-test-architecture-sandbox-and-ci-gate.md) 曾为 `.sandcastle` 保留的常驻边界单测例外。
- **声明式薄接入契约与受信任基线**：本仓仅维护面向 `shgas-afk` 的目标仓库契约——[`.sandcastle/repo.yaml`](../../.sandcastle/repo.yaml)、沙箱 `Dockerfile`/`.dockerignore`、`start-test-infra.sh`、`prompts/` 与清单内的角色配置。全部执行控制资产均由 `shgas-afk` 从受信任远端基线分支读取，且托管克隆、工作树、缓存与日志完全隔离在 `shgas-afk` 独立数据目录内，不再污染本仓工作区。
- **延续既有安全与交付不变量**：继续保持无特权单容器沙箱（无 `docker.sock`、无 `--network=host`）、只读双轴评审隔离、Git 合并历史与 GitHub Issues/PR 双事实权威，以及 AFK 止于 PR 交付（合入资格仍由远端 GitHub Actions `ci-gate` 与人工审阅决定）。
