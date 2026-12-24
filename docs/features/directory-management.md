# 用户、组织与任职

## 删除后复用编码

删除组织、岗位或普通角色后，可以用原编码创建新对象。暂停或停用仍占用编码。`iam:admin` 和 `iam:hr-admin` 删除后也保留编码。

新对象使用新 ID。旧任职、责任任命和角色分配仍关联原 ID。[应用准入条件](../adr/0051-enforce-admission-before-issuing-application-login-grants.md)按编码匹配，复用前请确认原条件是否仍适用。

## 账号与任职生命周期

停用账号可能只是临时阻止登录。离职还会结束任职并影响组织责任。重新启用账号无法恢复已结束的任职，原因见 [ADR-0011](../adr/0011-model-employment-as-an-immutable-tenure-lifecycle.md)。

### 任职状态计算

任职有效期按北京时间自然日判断。日期已进入有效期也可能仍处于人工暂停状态。跨日异常需要同时看[人工变更](../../apps/iam-backend/test-integration/admin/employment)和[定时扫描](../../apps/iam-backend/test-integration/worker/employment)。

## 组织责任管理

组织责任描述业务分工，不能据此推断管理权限。任职变更会影响承载的责任，恢复任职时还要考虑责任名额是否已由他人占用。见 [ADR-0014](../adr/0014-model-organization-responsibility-as-employment-bound-fact.md) 和[责任解析测试](../../apps/iam-backend/test-integration/directory/assignment-resolution/organization-responsibility)。

## 目录自定义属性

停用定义或选项保留存量值。评估重新启用的影响时，需要考虑历史值重新可见的范围。

## 目录搜索

Admin 读源事实，接入方读已发布资料。两端结果短暂不同可能来自发布进度或披露范围。排查前先固定查询时点与调用方身份，见[目录发布与核验](../../apps/iam-backend/src/documents/core/README.md)。
