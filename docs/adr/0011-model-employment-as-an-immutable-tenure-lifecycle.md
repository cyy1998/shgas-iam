---
status: accepted
---

# 将 Employment 建模为不可重开的任职期

Employment 表示一次不可重开的任职期，而非可反复启停或删除的关系槽；Pause 可恢复，End 不可逆，返聘、重新任职与转岗均新建记录。具体日期与状态计算表见[用户、组织与任职](../features/directory-management.md#账号与任职生命周期)。

## 决策与取舍

- **复用 `startTime`/`endTime` 为按日区间并与状态正交**：将起止字段直接调整为北京时间自然日左闭右开 `[startTime, endTime)`，避免维护第二套有效期字段；引入“未启用”状态并坚持 Effective Employment 仅由 `Enable` 且非历史墓碑决定（不按读取时刻日期过滤），使实际生效与生命周期状态唯一一致。代价是日期边界不保证即时失效，须依赖 Worker 每日零点与启动补扫及文档异步发布。
- **结束覆写截止日与冲突清空开始日**：系统结束任职时将 `endTime` 改写为实际结束日，若原 `startTime >= endTime` 则自动清空 `startTime` 并在审计保留原值，拒绝伪造一天区间或阻断正常结束操作；代价是不能仅凭最终日期还原原计划，须查审计。
- **父完整性与乐观并发边界**：Open Employment 必须引用启用且未删除的组织与岗位，由写入预检、Document builder 失败关闭守卫及 `iam-ops employment verify` 全库诊断共同承担，拒绝下游静默过滤坏任职（以免随父状态变化自动复活）。按 [ADR-0025](0025-align-admin-mutation-results-with-committed-facts.md) 仅锁现存选中行，现阶段接受跨表父完整性、并发新增与 Primary 唯一性的乐观边界；未来引入外部 Authority 时禁止 last-writer-wins 覆盖同一任职期。
- **独立于会话与历史墓碑**：普通任职变化只令文档失效，不撤销会话；Legacy Employment Tombstone 保留原事实且不推断结束日。
