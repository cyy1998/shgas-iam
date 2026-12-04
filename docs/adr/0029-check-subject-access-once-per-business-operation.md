---
status: accepted
---

# 每次业务操作只取得一次 Subject Access 许可

每次独立业务操作在首次取得可信主体后，获取绑定该主体与访问代际的 Subject Access Permission 并固定为本次操作结果（由同操作的分支与主体投影共享）；下一次操作必须重新检查。实现与恢复见 [Subject Access README](../../apps/iam-backend/src/identity/subject-access/README.md)。

## 理由与代价

- **避免操作内观察点漂移**：在 Kernel、Projection 与 handler 中反复查账号状态会导致重复 I/O 与中途翻转。选择单次操作许可，接受账号在获许后被停用或删除时在途操作仍可完成的窗口，新操作立即观察新状态。
- **严格绑定与 fail-closed**：许可不是可随意复用的请求级 boolean；持久化的主体/代际记录不构成许可，prepared 路径不得合成成功上下文，屏障缺失、blocking 或基础设施故障必须 fail-closed。Kernel 只管会话生命周期而不解释 Barrier，投影复用既有许可而不另建第二套访问裁决。
- **不可从缓存 miss 隐式恢复**：管理端会话列表可见不证明账号可访问；重新启用账号依赖完整已发布 Facts 与访问屏障收敛，绝不复活旧代际或已撤销会话。
