# Worker

常驻消费 `user-document` 与 `organization-document` 队列，提供 health/readiness 与可选只读 Bull Board，并运行任职日度任务与按配置启用的周期 repair。配置见 [.env.example](../../../env/worker/.env.example) 与 [env.ts](env.ts)（`IAM_WORKER_ENABLED_MODULES` 支持 `all`、`none` 或模块列表，未知模块启动失败；停机按注册反序关闭资源）。

[bootstrap.ts](bootstrap.ts) 装配常驻连接、队列模块、就绪检查与调度。目录和文档模块分别持有业务写入与文档处理。

## 周期 repair

- 仅在对应 consumer 与开关同时开启时运行；首轮启动后串行按间隔调度。每轮通过当前 Bun 运行时拉起私有子进程（独立连接与 deadline）；多实例靠持久领取、版本号与处理 token 仲裁。两类 repair 均处理 Outbox 与 Rebuild State 的唤醒，文档由 consumer 发布。User Document 发布提交后，consumer 尽力删除对应的 Subject Facts 缓存键。
- **优雅停机与精确取消**：先停调度，终止并等待 repair 子进程退出，再确认本轮 PG 连接关闭后关闭常驻资源。父进程持有连接 UUID，强杀子进程时仍可精确取消数据库查询；清理失败停止后续该类轮次并保留原始错误。
- 底层职责：`@backend/platform/db/maintenance`（单次 PG 连接与取消）、`@backend/platform/runtime/maintenance`（离线 Redis/deadline/关闭）、`@backend/platform/runtime/process`（Linux 所属进程树）；人工维护见 [Ops](../ops/README.md)，配置监控见[周期任务与监控](../../../../../docs/releases/data-maintenance.md#周期任务与监控)。

## 任职有效期

- 启用 `user-document` 模块后，[任职扫描命令](../../directory/employment/sweep.ts) 在启动时及 `Asia/Shanghai` 每日 `00:00` 运行。每轮先扫描到期任职，再扫描可启用的未启用任职。单条在 PG 事务内锁定重验，结束时按 ID 顺序锁关联责任，并在同一事务提交事实、system 审计与 Outbox。
- 关注事件 `employment.lifecycle.started` / `completed` / `failed` / `transition_failed`；修复故障后重启该 Worker 触发补扫或等待次日零点。对外资料可能晚于状态转换，业务规则见[任职状态计算](../../../../../docs/features/directory-management.md#任职状态计算)。
