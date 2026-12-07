---
status: accepted
---

# 将组织责任类型改为管理员可配置并由数据库强约束开放名额

修订 [ADR-0014](0014-model-organization-responsibility-as-employment-bound-fact.md) 中关于 Type Catalog 由代码封闭维护与按固定类型建立部分唯一索引的决策。组织责任类型迁入数据库 `organization_responsibility_type` 表，由完整管理员按需配置与启停；预置的 `head` 与 `supervising` 和自建类型遵循同一规则。业务规则见[组织责任管理](../features/directory-management.md#组织责任管理)。

## 决策

- **可配置类型目录与受控生命周期**。`organization_responsibility_type` 持久化责任类型目录，数据库迁移预置 `head`（默认 `single`、`display_order` 为 `10`）与 `supervising`（默认 `multiple`、`display_order` 为 `20`）。`code` 创建后不可变，`name`、可空 `description`、`displayOrder` 与 `assignmentCardinality`（`single` 或 `multiple`）可由完整管理员编辑；类型不可删除，仅支持启用与停用。HR 管理员仅可读取类型目录。
- **以 `open_cardinality` 复合外键级联强约束开放名额**。`organization_responsibility_assignment` 增加 `open_cardinality` 列，经 `organization_responsibility_assignment_open_cardinality_check` 约束保证开放任命（启用或暂停）非空且已结束任命为 `NULL`。保留 `org_resp_assignment_type_code_fkey` 保护全部历史引用，并增加复合外键 `org_resp_assignment_open_cardinality_fkey` 引用 `organization_responsibility_type(code, assignment_cardinality)` 且配置 `ON UPDATE CASCADE`。以按名额拆分的 `org_resp_assignment_open_single_unique_idx` 与 `org_resp_assignment_open_multiple_unique_idx` 取代按固定类型编码建立的旧索引。切换 `assignmentCardinality` 时，数据库原子级联更新开放任命的 `open_cardinality` 并校验唯一性，已结束历史不受影响。
- **类型优先加锁顺序**。涉及类型配置与开放任命写入的并发路径统一先锁 `organization_responsibility_type`，再按 `id` 升序锁 `organization_responsibility_assignment`。`updateType` 对类型加 `FOR UPDATE` 锁。修改 `assignmentCardinality` 时，若目标为 `single` 则先检查是否存在目标组织持有多条开放任命；随后无论切换方向均按 `id` 升序锁定该类型全部开放任命再执行更新，使 `ON UPDATE CASCADE` 与任职生命周期级联保持同一锁序、避免死锁。`setTypeEnabled` 对类型加 `FOR UPDATE` 锁，停用前确认不存在开放任命。`createAssignment` 与 `resumeAssignment` 对类型加 `FOR SHARE` 锁后再校验 `enabled`、名额或获取任命行锁，串行隔离并发停用与名额切换。
- **按披露影响选择性重发文档**。User Document 仅嵌入责任类型的 `code` 与 `name`，并按 `displayOrder`、`code`、`targetOrganization.code` 排序。仅当 `name` 或 `displayOrder` 变化时，写路径登记 `organization-responsibility-type` 源变更，由 Worker 异步重建有效持有人文档；仅修改 `description` 或 `assignmentCardinality` 不触发文档重建。

## 取舍

- **以冗余 `open_cardinality` 换取数据库级强名额约束**。PostgreSQL 部分唯一索引无法跨表引用类型表，在开放任命行维护 `open_cardinality` 并配合 `ON UPDATE CASCADE` 避免了应用层竞态与自定义触发器，代价是切换 `assignmentCardinality` 期间需锁定该类型及其全部开放任命。解析层 `@backend/directory/assignment-resolution/organization-responsibility` 同时校验开放任命引用类型存在、处于启用态且 `open_cardinality` 与类型当前 `assignment_cardinality` 一致。
- **禁止删除类型以保留历史可读性**。停用类型须先结束全部开放任命，阻止新建或恢复任命；已结束历史仍保留外键引用并沿关联读取当前类型元数据，不额外存储历史类型名称快照，与 [ADR-0025](0025-align-admin-mutation-results-with-committed-facts.md) 保持一致。
