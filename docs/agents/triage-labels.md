# Triage Labels

工程 skills 使用 5 种 canonical triage roles；本文件映射为本仓库 GitHub Issues 使用的实际标签字符串。本仓库保持与上游一致的原标签名，不得因远端暂时缺少标签而静默改用其他名称。

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

当 skill 要求应用某个 triage role（例如“apply the AFK-ready triage label”）时，使用上表对应字符串。注意消费边界：

- **单独带 `ready-for-agent` 的普通 Issue**（如经 `/triage` 整理的 `bug` / `enhancement`）**不会被 `shgas-afk` 拾取**，仅面向交互式 Fast Track 或显式 `/implement`；
- 要交由 `shgas-afk` 无人值守执行，必须具备 `type:spec` + `ready-for-agent` 且至少挂载 1 张 `type:ticket` 子票（不得仅给单 Issue 加 `type:spec` 而不拆票）；打标顺序须遵守[设计与执行交接](sandcastle-afk.md#设计与执行交接)（先建图、推分支并过门禁，最后先子票后父 Spec 补打 `ready-for-agent`）。

## Spec 与实施票类型

- `type:spec`：完整需求（父 Spec）；
- `type:ticket`：有父 Spec 的实施票。

两者互斥且独立于上表 triage 状态；原生父子与阻塞关系见 [Spec 任务图](issue-tracker.md#spec-任务图)。

## AFK 执行档位与暂停标签

Sandcastle AFK 在上述准入与类型标签外固定使用三个控制标签（交接与暂停恢复见 [Sandcastle AFK 工作流](sandcastle-afk.md#设计与执行交接) 与 [ADR-0061](../adr/0061-delegate-afk-orchestration-to-shgas-afk-thin-contract.md)）：

| Label             | 适用对象      | 含义                                                                                                                                     |
| ----------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `agent:light`     | Ticket        | 设计期指定轻量档位，AFK 路由至 `implementer_light`（与 `agent:deep` 互斥）                                                               |
| `agent:deep`      | Ticket        | 设计期指定深度档位，AFK 路由至 `implementer_deep`；未打档位标签默认 `standard`                                                           |
| `needs-attention` | Spec / Ticket | 在 Spec 上标记需人工介入暂停（亦可用于主动软停止）；在 Ticket 上排除派发并**阻断该 Spec 进入评审与 PR 交付**（如需跳过须移出或关闭该票） |
