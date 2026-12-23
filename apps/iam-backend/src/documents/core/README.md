# Documents

## 共享发布与恢复

展开前，变更仅存于 pg-boss。展开后，文档行的目标版本与已发布版本决定是否需要补发。首次发布前没有已发布版本，删除后保留带版本的墓碑。重新领取任务会使旧处理者失去发布资格，即使它更晚完成构建。见[批量发布测试](../../../test-integration/documents/update/processing)与[恢复手册](../../../../../docs/releases/data-maintenance.md)。

## Organization Search 发布与核验

组织搜索和用户资料独立发布。在一次查询中同时观察到新旧关系，并不足以认定源数据损坏。核验时需要区分发布滞后、投影错误与源事实异常。见[组织核验测试](../../../test-integration/documents/organization/verification)和[用户核验测试](../../../test-integration/documents/user/readiness)。
