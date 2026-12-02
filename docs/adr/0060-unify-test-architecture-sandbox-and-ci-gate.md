---
status: accepted
---

# 统一纯 Linux 基线、测试分层、单容器沙箱与 CI 权威门禁

本决定整合纯 Linux 运行面、L1/L2/L3 测试分层、无特权单容器沙箱、生产容器 E2E 与 GitHub Actions `ci-gate` 权威门禁。具体规则、命令坑点与资源隔离见[测试与验证](../engineering/testing.md)。

## 纯 Linux 基线与工具链简化

- **Linux-only 快速失败**：全部生产服务、中间件与 AFK 均运行在 Linux；决定退役 Windows（`win32`）与缺乏实测的 macOS（`darwin`）适配层（PowerShell Job Object、`taskkill`、NTFS retry 等），在 `process.platform !== "linux"` 时显式快速失败。代价是 Windows/macOS 贡献者须经 WSL2 或 Linux 容器运行。
- **单一进程树回收、源码运行 Worker 与真 `SIGTERM`**：以 `/proc/<pid>/environ` 归属标记与 POSIX `-pid` 进程组统一回收测试后代进程；Worker 生产仅保留源码运行路径，移除未用于生产的 `bun build --compile` standalone 分支；测试直接投递真实 OS `SIGTERM`，退役 Windows 时代引入的假 `SIGTERM` 预加载夹具。

## 测试分层与 L2 资源解耦

- **三层最小依赖集合 + 6 个根命令**：按外部依赖分为 Unit（L1，含前端 Vitest `node`/`dom` 与 Vite 代理单测，退役前端 Playwright 与手写构建指纹缓存）、Integration（L2，统一归 `pnpm test:integration`）与 Full-system E2E（L3，`pnpm test:e2e`）。面向使用者的根入口收敛为 `check`、`fix`、`test:unit`、`test:integration`、`test:e2e`、`verify`，退役旧路径门禁包装脚本与 Collection Guard；根工具链默认采用一次性行为验证（[ADR-0059](0059-adopt-native-sandcastle-afk-orchestration.md) 曾为 `.sandcastle` 保留的窄范围常驻边界单测例外已随 [ADR-0061](0061-delegate-afk-orchestration-to-shgas-afk-thin-contract.md) 编排迁出移除）。
- **基础设施供给与执行分离**：本地 Compose、AFK 沙箱与 CI 各自提前启停独占服务，根 runner 统一消费 `IAM_TEST_POSTGRES_URL` / `IAM_TEST_REDIS_URL`（替代旧 25 个包级变量），维持容器网络稳定避免宿主 `NETLINK_ROUTE` 中断浏览器连接；PG 建模板前强校验防误连开发/系统库并按文件克隆，Redis 按任务分 `/1`–`/31` 独占槽位。

## 无特权单容器沙箱与生产容器 E2E

- **预装四件套的无特权单容器**：沙箱镜像预装 PG/Redis/etcd/APISIX 且非 root 按需拉起，彻底移除 `docker.sock`、`--network=host`、Sysbox 与 Sidecar；代价是镜像体积增大，换取更窄安全边界与自动随容器回收。
- **单生产容器 E2E + `e2e-stubs` + 原地快照复位**：退役 Hybrid 宿主混跑与独立 Container Smoke，[Playwright 容器套件](../../e2e/system/playwright.config.ts)收集 `specs/container/` 下的业务旅程，直接运行生产 Dockerfile 构建的 Compose 栈。测试侧替身收口至独立轻量 `e2e-stubs` 容器（拦截企微 HTTPS、承接 SMS 轮询、托管 RP 回调页），不侵入生产镜像。单 Playwright worker 在每个 spec 边界原地恢复 PG/Redis 快照并重置桩状态，依赖单 worker 串行与资源独占换取整轮免重建容器。

## GitHub Actions `ci-gate` 合入门禁

- 公开仓库运行在 GitHub-hosted `ubuntu-latest`（只读 `contents`、PR 不注真实外部 Secret）。纯文档 PR 与纯文档 `main` push 运行 `doc-check`，代码变更的 Ready PR 并行运行 `fast`、`integration`、`e2e`。`ci-gate` 是 `main` 的唯一 Required Check，明确拒绝跳过 `e2e` 的代码变更 Draft PR。
- **重开 ADR-0060 原先每次 `main` 代码 push 都跑全量 E2E 的决定。** Ready PR 的 `ci-gate` 已在最新 `main` 基线上验证代码。正常合入后运行 `fast` 和 `e2e-cache-warm`，减少重复运行，同时为后续 PR 刷新 `main` 上可共享的 BuildKit GHA 缓存。这个路径由独立检查 `main-cache-warm-gate` 汇总。
- **启用前提**为覆盖 `refs/heads/main` 的 Active Ruleset。要求通过 PR 合入，唯一 Required Check 为 GitHub Actions 的 `ci-gate`，开启 Require branches to be up to date、阻止 force-push 和限制删除，且任何可用 bypass 都不能绕过这些前提。无法确认 push 的前序 SHA 是当前提交祖先时，自动回退到全量验证。
- **合入后全量兜底**由每日北京时间 03:17 的 `schedule` 和手动 `workflow_dispatch` 触发，两者都走 `ci-gate` 的全量路径。CI E2E 固定两个 Playwright 分片，每片有独立 Compose 栈。全量 E2E 只有 `main` 上非 PR 运行的第 1 片可导出 BuildKit GHA 缓存，其余分片只读。
- **接受合入后延迟发现 E2E 回归的风险。** 类似 Run #21 的偶发 E2E 超时，可能延至次日定时全量才暴露。若 Ruleset 无法持续保证最新基线上的 PR 全量检查，或夜间验证持续漏跑、合入后反复发现回归且延迟已影响处置，恢复每次 `main` 代码 push 的全量验证。
