---
status: accepted
---

# 角色模型、组合继承与解析

IAM 交付 Role、Role Assignment 与 Effective Role 事实，接入应用自行解释业务权限。本决定统一角色模型（退役权限点派生层）、全局角色命名空间、跨 Client 组合继承及集中解析边界。业务规则见[角色、管理授权与审计](../features/roles-and-authorization.md)。

## 退役权限点派生层

- **只交付角色事实**：直接移除 IAM 内的 Privilege 权限点与角色派生层，不保留兼容占位字段或双代运行；代价是接入应用承担细粒度业务权限解释与本地副本清理责任，换取单一授权事实模型。

## 全局角色与编码命名空间

- **显式类型 + `global:` 前缀隔离**：提供无 Client 归属的 Global Role，复用任职/岗位/组织分配，避免逐应用复制角色导致启停进度漂移。**服务端同时以显式角色类型决定可见范围、以 `global:` 前缀保留命名空间（并禁止新建 `global` / `global:*` 编码的 Client）**，防止仅凭存量编码意外把 Client Role 扩大披露给其他应用；角色归属、形态与编码创建后均固定。

## 跨 Client 组合继承

- **先完整展开再按归属披露**：显式创建的 Composite Role 可跨 Client 多层嵌套包含其他角色且全局无环（允许空组合授予自身）。对外先在有效任职上递归展开去重，再按结果角色归属披露——中间不可见角色仍可传递最终可见角色，Client 维护或停用不阻断跨应用继承。相比限同 Client 内组合，代价是一次包含关系编辑可能同时影响多个应用及 Admin 授权（继承得到的 `iam:admin`/`iam:hr-admin` 同样参与 [Admin 授权](0017-centralize-admin-role-policy-with-request-time-scope.md)）。
- **删除清理边界**：有直接分配的角色须先撤销分配，通过检查后在软删除同事务自动解除全部包含关系，并在 Outbox 保留变更前关联以确保旧路径用户被正确失效。

## 集中解析与保守反向失效

- **独立解析包归属**：Effective Role 正反向解析集中在 `@iam/assignment-resolution/role-assignment`，避免把授权语义塞进 `@iam/db`、让纯 `@iam/domain` 依赖数据库或让 Admin 依赖 User Document 构建器；批量接口查询次数不随输入 ID 数量增长。
- **宁可多建绝不漏撤**：反向失效用于定位受角色/岗位/组织/组合关系变更影响的 dirty users，即使目标已停用仍须展开——接受保守范围带来的额外重建，绝不接受漏撤旧授权。遵循 [ADR-0011](0011-model-employment-as-an-immutable-tenure-lifecycle.md)，任职自身岗位/组织的完整性由写入与 Document builder 负责，解析器仍校验角色分配目标与 Role 自身有效性，账号状态由调用方另行判断。实现见 [Assignment Resolution README](../../apps/iam-backend/src/directory/assignment-resolution/README.md)。
