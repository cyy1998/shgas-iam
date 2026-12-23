# Worker

文档 Worker 用 pg-boss 领取展开、重建和巡检任务。每 5 分钟检查积压与死信，每天核验最终内容。定时核验不写文档。源数据有变更但没有展开记录时，按[维护手册](../../../../../docs/releases/data-maintenance.md)执行回填。见[队列测试](../../../test-integration/documents/pg-boss)。

任职变更与资料发布存在时间差。跨日故障恢复后，先确认[有效期扫描](../../../test-integration/worker/employment)是否已补跑，再判断是否需要重建资料。
