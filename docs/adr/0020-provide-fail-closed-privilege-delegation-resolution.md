---
status: accepted
---

# 直接 Client 委托的失败关闭解析与写入协调

[应用委托](../features/client-delegation.md)只解析一跳。沿链递归或代选一条冲突记录可能扩大代办范围。动态子树省去逐个维护新组织的成本，代价是移动组织也会改变已有委托的覆盖范围。

同一委托人的首次并发写入没有现成的委托行可锁。锁定已有 User 行能覆盖空槽竞争，代价是同一委托人互不相关的写入也会串行。删除依赖的预检边界见 [ADR-0025](0025-align-admin-mutation-results-with-committed-facts.md)。

旧权限集合的跨应用归属无法可靠推断。切换到单个 Client 时选择清空重配，接受失去应用内权限粒度的代价。
