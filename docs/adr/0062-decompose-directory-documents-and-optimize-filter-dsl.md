---
status: accepted
---

# 目录文档列级垂直拆块与 Internal Filter DSL 查询优化

修订 [ADR-0046](0046-unify-user-and-organization-read-documents.md) 中单列大 JSONB 布局与目录搜索读路径逐行整文档校验的约束，同时延续其单表原子快照、唯一持久来源、版本化墓碑与维护窗口单代重建原则。用户与组织目录文档在 `schemaVersion = 2` 取消大一统 `document` JSONB 列，改为单行内按可见性与访问频率列级垂直拆块，并将 Internal 目录搜索演进为按需列投影、三级索引下推与信任写路径的零拷贝复用。

## 核心取舍

- **单行垂直拆块而非多文档或关系子表**：`user_document` 拆为统一 `search_visible` 墓碑标志、独立根标量列（`COLLATE "C"`）、可空 `custom_attributes`、100% 纯净公开 `public_employments`、Client-first 且带 `"c:"` 键前缀的 `employment_roles`（规避 Zod v4 `z.record` 静默丢弃 `__proto__` 键，校验长度前先剥离前缀）、极稀疏 Subject Facts 私有列 `responsibility_target_org_attrs` 与衍生倒排数组 `org_path_codes`/`role_keys`；`organization_document` 同步拆为根标量、`path`、`custom_attributes` 与 `path_codes`。拒绝按 `(user, client)` 复制多份文档（写放大且破坏单快照）与取消组织路径内联（破坏跨对象快照一致性），暂不引入独立关系索引子表（保留未来无升代在线外挂余地）。代价是一次维护窗口单代停流切换。回退有 Redis 发布依赖的旧版本时，按旧版本手册恢复其运行状态。当前 Subject Facts 缓存见 [ADR-0063](0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md)。
- **目录搜索信任写入完整性与校验分层**：在发布前按公开白名单显式构造与强 Zod 校验、PostgreSQL 显式键存在性与 `IS TRUE` 的跨列 `CHECK`、以及全列只读 `verifier` 门禁守住持久层完整性的前提下，Internal 目录搜索改为按 `schemaVersion = 2` 信任已写入拆列，移除每行全文档 Zod 校验，整选纯净公开子树直接 O(1) 引用复用；不再承诺搜索热路径检出整选子树内部深层篡改，仅在执行异常、墓碑泄漏、顶层列或角色桶损坏与裁剪容器异常时返回 `503`。单行精确详情（`GET /:username`、`GET /:orgCode`）明确作为读取并严格校验完整发布行的单行例外；应用准入（按权威拆列禁用衍生候选）与 SSO Subject Facts 维持强 Zod fail-closed 校验不变。
- **三级索引下推与 `@? ($param::jsonpath)`**：移除按叶子重复内联的整文档投影 SQL；根标量直推独立列（无长度修饰 `text[]`、可空 `IS NOT NULL` 守卫、严格小写 UUID 与共用叶子层拦截不可表示 Unicode），高频组织子树与角色命中 `text[]` GIN 并在任职循环外每候选用户一次提取角色槽位复核；长尾嵌套路径在纯净 `public_employments` 上建 `GIN (jsonb_path_ops)`，以参数化 `@? ($param::jsonpath)` 在单条路径内用 `||` 覆盖满额 50 值单次 `Bitmap Index Scan`（拒绝多分支 `@>` 扇出截断与退化全表扫描的 `jsonb_path_exists` 函数），仅作候选加速并始终保留精确 SQL 复核与极性守卫。组织表 `code` 采用非唯一单列局部 B-Tree 兼容历史超长唯一编码，拒绝为无长度上限的组织 `name` 建全值 B-Tree。
- **窄行延迟关联、纯列投影与运行期治理**：分页采用窄主键/排序键 CTE 延迟回表；`@iam/contracts-directory` 仅编译公开选择路径与纯 JS 投影计划，`@backend/documents/core` 映射到物理列以跳过无关 TOAST 读取与他应用角色传输（`roles`-only 查询带回键存在位与类型防止静默降级）。同步对齐组织 `/search-dsl` 422 映射与详情 `503` OpenAPI，并收口脱敏 `503` 阶段诊断与四池连接/排队退避治理。
