---
status: accepted
---

# 集中 Admin 授权并校验 HR 双端范围

Admin Authorization Policy 在服务端按请求时 PostgreSQL 当前角色、任职与组织事实映射动作与数据范围：`iam:admin` 拥有全局权限，`iam:hr-admin`（归属 `iam-admin`）按承载该有效角色的任职一级根并集取得 HR 范围，多角色取并集。业务边界见[Admin 权限与 HR 范围](../features/roles-and-authorization.md#admin-权限与-hr-范围)。

## 权威与观察时点

- **拒绝异步快照与前端镜像**：不把异步 User Document、Redis 授权快照或前端 `allowedActions` 当作授权源，也不引入内置角色或自动 provisioning；每次 mutation 均由服务端授权。
- **并发撤权窗口**：接受请求时观察后的并发撤权窗口——已通过检查的在途请求可能在撤权后提交，后续请求观察新范围。单靠缓存或在 middleware 多查一次无法消除该竞态；若未来并发写者使此窗口不可接受，须统一决策 transaction-bound 授权锁定方案。

## HR 组织责任的双端边界

- **拒绝单端或同根限制**：holder 任职所属组织与 target 组织必须**同时**位于当前 HR 范围（允许跨越同一管理员的不同授权根），已结束历史亦按当前范围判断而不存创建时授权快照。拒绝仅查 target（泄露并操纵范围外 holder）、仅查 holder（篡改范围外 target）或任一端通过（跨树责任沦为越权桥），也不强制同根以免限制本就拥有两端权限的 HR。
- **隐藏存在性与安全阻塞提示**：分页前过滤两端、写入在事务内复查；越界责任占位或阻断组织变更时仅返回安全提示，不泄露 holder、路径或隐藏 ID，且不附带审计查看权。
