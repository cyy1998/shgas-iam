# Triage Labels

工程 skills 使用 5 种 canonical triage roles；本文件映射为本仓库 GitHub Issues 使用的实际标签字符串。本仓库保持与上游一致的原标签名，不得因远端暂时缺少标签而静默改用其他名称。

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

当 skill 要求应用某个 triage role（例如“apply the AFK-ready triage label”）时，使用上表对应字符串。

## Spec 与实施票类型

- `type:spec`：完整需求（父 Spec）；
- `type:ticket`：有父 Spec 的实施票。

两者互斥且独立于上表 triage 状态；原生父子与阻塞关系见 [Spec 任务图](issue-tracker.md#spec-任务图)。

## AFK 执行档位与暂停标签

Sandcastle AFK 在上述准入与类型标签外固定使用三个控制标签（交接与暂停恢复见 [Sandcastle AFK 工作流](sandcastle-afk.md#设计与执行交接) 与 [ADR-0061](../adr/0061-delegate-afk-orchestration-to-shgas-afk-thin-contract.md)）：

| Label             | 适用对象      | 含义                                                                           |
| ----------------- | ------------- | ------------------------------------------------------------------------------ |
| `agent:light`     | Ticket        | 设计期指定轻量档位，AFK 路由至 `implementer_light`（与 `agent:deep` 互斥）     |
| `agent:deep`      | Ticket        | 设计期指定深度档位，AFK 路由至 `implementer_deep`；未打档位标签默认 `standard` |
| `needs-attention` | Spec / Ticket | 标记需人工介入暂停的 Spec（亦用于主动软停止），或在 Ticket 上排除就绪派发      |
