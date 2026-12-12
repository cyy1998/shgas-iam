# 角色、管理授权与审计

## 角色授予与可见性

IAM 交付角色事实，接入应用解释业务权限。组合角色可以跨应用传递资格。接入方看不到中间角色，也可能经这条路径获得最终可见的角色。见 [ADR-0049](../adr/0049-compose-roles-across-clients.md) 和[分配解析测试](../../apps/iam-backend/test-integration/directory/assignment-resolution/role-assignment)。

## Admin 权限与 HR 范围

HR 可以查看资料，不代表有权更改账号的全局状态。跨组织任职时，停用账号会同时影响范围外的任职，转岗也涉及来源与目标两端。判断权限时以请求当时的有效任职为准。见 [ADR-0017](../adr/0017-centralize-admin-role-policy-with-request-time-scope.md) 和[授权测试](../../apps/iam-backend/test-integration/admin/authorization)。

## 审计日志

解读审计缺口时，先区分同事务写入、先作用后审计和先审计后交付。前两者在审计失败时对业务结果的影响不同。对凭据读取而言，有审计记录也不能证明调用方收到了响应。见[写入恢复](../engineering/backend-architecture.md#admin-写入结果与失败恢复)和[审计测试](../../apps/iam-backend/test-integration/admin/audit)。
