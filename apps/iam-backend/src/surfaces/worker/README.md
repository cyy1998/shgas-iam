# Worker

周期修复处理未完成的发布。判断是否需要人工干预时要看最早未完成任务及其推进情况，队列为空也可能还有未发布版本。见[调度测试](../../../test-integration/worker/runtime)和[维护手册](../../../../../docs/releases/data-maintenance.md)。

任职变更与资料发布存在时间差。跨日故障恢复后，先确认[有效期扫描](../../../test-integration/worker/employment)是否已补跑，再判断是否需要重建资料。
