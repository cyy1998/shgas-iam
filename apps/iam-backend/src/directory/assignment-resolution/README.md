# Assignment Resolution

## 角色分配解析

`@backend/directory/assignment-resolution/role-assignment` 负责正向解析有效角色，以及反向查找受变更影响的用户。常规查询由 composition 绑定当前连接，失效展开使用事务实例。
正向解析校验任职、分配目标和角色的有效性，岗位与直属组织的完整性由 Document builder 校验；反向解析覆盖因角色、岗位或组织失效而受影响的用户。
管理端直接维护角色分配（assignment），协议层读取已发布的 Facts。
[公开接口](role-assignment/index.ts) · [ADR-0049](../../../../../docs/adr/0049-compose-roles-across-clients.md)

## 任职生命周期

Admin 暂停、恢复、改期、结束、转岗、离职和 Worker 扫描共用 `@backend/directory/assignment-resolution/employment-lifecycle`。
调用方开启事务并按 ID 升序锁定选中的全部 Employment。生命周期模块随后按 ID 升序锁定需要级联的 Assignment。
恢复、改期和扫描在取得 Assignment 锁后重新读取时钟，并按北京时间自然日判断状态。扫描在锁前和锁后都校验扫描日期。
离职在锁齐 Employment 和 Assignment 后重验 HR 范围，再读取结束时刻。

生命周期模块写入任职转换，级联暂停启用责任或结束开放责任，并按 Admin 或 Worker 来源记录责任审计。
结束任职时清除主任职标记。调用方用返回的状态、日期和时刻记录业务审计，并在原事务中将返回的 `documentChanges` 登记至 User Document Outbox。
[任职生命周期](employment-lifecycle.ts) · [ADR-0011](../../../../../docs/adr/0011-model-employment-as-an-immutable-tenure-lifecycle.md) · [ADR-0025](../../../../../docs/adr/0025-align-admin-mutation-results-with-committed-facts.md)

## Organization Responsibility 解析

- **读取与完整性**：`@backend/directory/assignment-resolution/organization-responsibility` 从数据库关联 `organization_responsibility_type`，按显式基准时间解析有效责任和跨树持有人（holder）。查询及完整性重查均排除已结束责任。若开放责任引用不存在或已停用的责任类型、`open_cardinality` 与类型当前 `assignment_cardinality` 不一致，或存在关联对象、父生命周期、有效期、名额或未知状态异常，均拒绝整批结果。组织变更覆盖子树任职用户和跨树持有人；责任类型的 `name` 或 `displayOrder` 变化经 `resolveHolderEmploymentIdsByTypes` 使有效持有人文档失效。

- **生命周期更新**：`/assignment-lifecycle-store` 按 `id` 升序锁定目标责任并更新生命周期，结束责任时将 `open_cardinality` 清为 `null`，由 Admin 责任 repository、Admin 任职命令和 Worker 任职扫描绑定至当前事务。

- **父级停用预检**：`/parent-lifecycle` 提供父组织写入侧预检，由组织写入命令和责任 repository 绑定至当前事务。
  父组织暂停或停用时按实际修改范围预检，拒绝时业务事实、审计及两类 Outbox 一并回滚；预检不额外加锁，也不防护并发幻读（phantom）。
  [公开接口](organization-responsibility/index.ts) · [责任规则](../../../../../docs/features/directory-management.md#组织责任管理) · [ADR-0014](../../../../../docs/adr/0014-model-organization-responsibility-as-employment-bound-fact.md) · [ADR-0065](../../../../../docs/adr/0065-make-organization-responsibility-types-configurable.md)
