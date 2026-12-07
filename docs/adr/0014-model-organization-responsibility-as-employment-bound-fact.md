---
status: accepted
---

# 将 Organization Responsibility 建模为任职绑定的非授权事实

Organization Responsibility Assignment 由 Employment 持有并指向任意目标组织，是独立于任职属性与角色授权的档案事实。原由 IAM 代码封闭维护的 Type Catalog 已由 [ADR-0065](0065-make-organization-responsibility-types-configurable.md) 修订为数据库持久化、完整管理员可配置的责任类型目录。业务规则见[组织责任管理](../features/directory-management.md#组织责任管理)。

## 理由与代价

- **集中解析与跨树失效**：Admin 与 Worker 在各自任职事务内共用 `@backend/directory/assignment-resolution/organization-responsibility` 的锁定、结束与正反向解析能力，使组织变更同时覆盖子树任职与跨树持有人，避免各协议各自拼装责任事实或多代混读。
- **事务与乐观并发边界**：选中行、级联状态、审计与 Outbox 同属一个 UnitOfWork；开放名额唯一约束与类型优先加锁顺序由 [ADR-0065](0065-make-organization-responsibility-types-configurable.md) 规定，现存目标按 [ADR-0025](0025-align-admin-mutation-results-with-committed-facts.md) 加锁，跨表 parent-vs-assignment 与 Resume-vs-Pause 仍接受乐观并发边界（需要强一致时再统一评估 `SERIALIZABLE` 或全局锁，不在单点零散补锁）。
- **读取校验范围**：Admin 列表/详情仅校验本次选中任命（含游标分页多取的下一页探测行）的关联对象、路径与父生命周期，命中损坏即整次失败；不将全库孤儿排查塞入常规查询（由独立诊断承担）。HR 越界或无法确认双端范围时按未找到处理，异常修复须经带审计的正式业务入口。
