# Ops

一次性命令入口为 `pnpm --filter @iam/backend iam-ops --help`。操作前先确认目标库与并发写入者，尤其是审计历史规范化。只读盘点只能证明当时的范围，执行写入前仍需确认写入者已停止。

恢复流程见[数据维护手册](../../../../../docs/releases/data-maintenance.md)，隔离与清理行为见[命令测试](../../../test-integration/ops)。
