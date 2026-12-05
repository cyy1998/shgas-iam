---
status: accepted
---

# 统一用户与组织的文档模型和搜索契约

用户与组织各自以一份已发布 Document 服务 Internal 搜索与精确详情，User Document 同时作为 Subject Facts 的唯一持久来源。统一前筛选、摘要、详情与 Facts 各自存事实容易在同次读取出现矛盾；选择单文档派生各视图，接受契约切换与协调升级成本。实现机制见 [Documents README](../../apps/iam-backend/src/documents/core/README.md)；`schemaVersion = 2` 的单行垂直拆块、目录搜索信任写入按需投影与三级索引下推修订见 [ADR-0062](0062-decompose-directory-documents-and-optimize-filter-dsl.md)。Subject Facts 在发布后尽力失效，读时按需回源，见 [ADR-0063](0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md)。

## 事实来源与发布边界

- **冗余完整路径与异步发布**：源表仍拥有关系权威，Organization Document 冗余存储完整路径以省去查询期层级组装（代价是增加存储与传输体积）。搜索与详情统一只读已发布版本，拒绝详情回源拼装（避免重现副本矛盾），接受新建暂缺、删除延迟退出与版本并存；删除采用版本化墓碑防止迟到任务复活已删对象。
- **提交后展开与两阶段可靠恢复**：源事务提交变更前必要绑定至 Outbox，提交后再展开受影响对象（源事务内展开会漏掉并发新增关联，见 `#239`）；两阶段持久状态承接恢复，队列仅作唤醒。代价是多维护一套可靠状态表。

## 搜索契约与恢复架构

- **收口 Internal Filter DSL 与 Schema 驱动**：直接退役 Public 搜索与非 DSL Internal 搜索，不保留兼容期或转发（委托仍由独立接口解析，两次调用各自观察事实）。合法路径与操作符由公开 schema 自动派生，避免多处重复白名单；子树匹配统一复用路径上的 `exists` 条件，免建专用操作符（代价是消耗更多表达式预算）。
- **页码分页与精确总数**：支持直接跳页并在单页同数据库快照返回精确总数，跨页独立观察（接受翻页重复或漏看），受语句与请求超时约束。v1 在裁剪前逐行校验整页文档。[ADR-0062](0062-decompose-directory-documents-and-optimize-filter-dsl.md) 将 v2 搜索改为按需投影，完整性由写入侧校验、PostgreSQL `CHECK` 与独立全列 verifier 保证。精确详情仍读取并严格校验完整发布行。
- **Worker 内置周期 repair 与单代切换**：自动 repair 收归对应 consumer 的 Worker 子进程（降低漏配外部 cron 风险，以进程启动成本换取清晰取消与清理边界）；不兼容布局采用维护窗口内单代全量重建与独立核验，拒绝双读或逐对象回退。
