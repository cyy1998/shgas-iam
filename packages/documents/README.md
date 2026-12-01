# @iam/documents

## 共享发布与恢复

`@iam/documents/user` 与 `@iam/documents/organization` 共享更新编排，各自维护数据、事务、构建与发布适配器。
API/Admin API composition 注入 producer，查询 composition 注入 repository，Worker composition 接入 consumer。

1. **源写入与版本登记**：与文档相关的源写入会在同一事务中提交业务事实、审计记录及实际发生变化的 Outbox。提交后基于同一快照展开受影响目标，原子登记目标重建版本和 Outbox 完成凭据；重复投递已完成消息时，仅按原版本触发唤醒。
2. **有界队列唤醒**：队列消息仅用于唤醒重建。同类通知按事务合并，提交后分批入队并共享本次入队总预算；入队失败时保留 Outbox，由两阶段 repair 回收失败或过期任务并重新投递。
3. **快照构建与原子发布**：领取重建版本与处理 token 后，构建器在同一只读源快照中生成文档并校验覆盖完整性。发布按条目数和文档字节数分组，锁定并重新校验版本与当前 owner，原子提交文档（或墓碑）、`processed` 标记以及待执行的缓存与访问屏障任务。
4. **并发隔离与故障重试**：repair 会跳过活跃事务，重新领取时更换处理 token，旧 owner 即使持有同版本也不能完成提交。确认已回滚的局部错误可在预算内重试或拆分批次；遇到连接异常、配置错误或提交结果未知时，立即停止拆分重试。已确认提交的对象仍会进入后处理。

`@iam/jobs/documents/user` 和 `@iam/jobs/documents/organization` 装配对应的 BullMQ producer 和 Worker。分批、预算、身份、确认和连接关闭由 `@iam/jobs` 管理。HTTP producer 与维护命令使用专用快速失败连接，常驻 Worker 保留长期重连。
[共享重建编排](src/update/batch-rebuild.ts) · [周期修复与监控](../../docs/releases/data-maintenance.md#周期任务与监控)

## User Document 失效

Outbox 记录变更来源、直接关联的用户及必要的原有绑定关系，消费者在事务提交后再展开受影响用户集合。删除角色分配、结束任职或组织责任时，仍会覆盖原本受影响的目标用户。

- **展开范围**：覆盖组织子树内的任职用户、跨树组织责任持有人（holder）、岗位、角色及其分配关系。
- **组合角色处理**：包含关系变更时登记包含方，角色状态变更时登记该角色自身；展开时沿当前包含关系向上查找祖先组合分配，断开包含关系的编辑也会单独登记受影响范围。受影响用户解析不依赖角色 `code` 前缀。
- **完成语义**：Outbox 标记为 `processed` 表示目标用户的重建需求已持久登记，不代表最终文档已发布完成。

## User Document 与 Subject Facts 发布

按同次唤醒有界批量构建，各用户独立版本与结果。人工全量 backfill 按源库存成页登记版本和完成凭据，再唤醒重建。
构建固定观察时点，校验有效任职、岗位、组织和完整路径。PostgreSQL 每个用户保存一行 v2 发布数据：

- 根标量使用独立列。可选 `custom_attributes` 无属性时使用 SQL `NULL`，有属性时保存非空 JSON 对象。
- `public_employments` 保存按公开白名单构造的任职、组织、岗位与责任。角色单独存入 `employment_roles`，包含按任职下标对齐的 `global` 与 `clients["c:" + clientCode]` 槽。Subject Facts 专用的责任目标组织属性保存在 `responsibility_target_org_attrs`，在任职与责任排序完成后生成下标。
- `org_path_codes` 与 `role_keys` 保存去重的倒排数组。墓碑以 `search_visible = false` 保留身份与发布元数据，清空业务列。Redis Subject Facts v2 的任职各自保存 `clientRoles`（同样采用 `c:` 键前缀）与 `globalRoles`。

- **重试预算与恢复** 发布事务会登记待执行的缓存与访问屏障任务，确认提交后再依次处理 Facts 缓存和 Subject Access。正常消费与 repair 共用同一版本的尝试预算，逐用户执行并按版本与 token 确认完成。
  缓存更新失败会保留待恢复任务，预算耗尽后交人工处理，且重置预算与重新领取须原子完成。Access lease 在实际修复该主体时领取。账号解除 blocking 遵循 [Subject Access 恢复与重新启用](../subject-access/README.md#恢复与重新启用)。
  [后处理器](src/user/worker/user-document-post-publication.processor.ts) · [日常修复](../../docs/releases/data-maintenance.md#user-document-日常修复)

- **墓碑与缓存回源** 只有已删除的用户发布墓碑，Pause/Disable 仍发布完整文档，源行缺失是异常。Redis 保留带版本墓碑以阻止旧发布或回填复活，比较保留 bigint 精度。
  Facts 缓存缺失、损坏或主体错配时合并回源，由已发布 PG 文档派生同版本 Facts 或墓碑。回填失败可使用合法 PG 结果，Redis 读取故障直接失败。
  [Facts reader](src/user/subject-facts/document-facts.reader.ts)

- **双存储只读门禁** PG gate 在 `REPEATABLE READ READ ONLY` 事务中按源事实重建并比对全部物理列与衍生数组，同时核对 schema 代际、墓碑、Outbox、Rebuild State、处理凭据、后处理任务及孤立记录；
  Redis gate 对照同一 PG 快照核验完整 Facts、墓碑与访问屏障。所有只读门禁均不写入、不入队也不触发修复，中途取消或中断不会返回完整核验通过结果。
  任职完整性另由 [Ops 的独立只读诊断](../../apps/ops/README.md#任职只读诊断)检查。
  [数据维护](../../docs/releases/data-maintenance.md#document-全量重建) · [Ops 维护测试](../../apps/ops/test-integration/user-document/user-document-maintenance.integration.test.ts)

## Organization Search 发布与核验

组织文档独立持有 Outbox、Rebuild State 和 Document。创建、状态变化与删除登记自身，code/name/type 变化登记子树，零行修改不登记。
提交后按当前闭包展开，后创建的后代由各自变化覆盖。单对象任务接入共享编排，在同一只读源快照验证完整路径。
v2 发布行包含根标量列、独立的 `path` 和可选 `custom_attributes` JSONB，以及用于子树筛选的 `path_codes` 倒排数组。已删除对象发布保留身份与版本、业务列为空的墓碑，源行缺失属于完整性错误。

独立 verifier 同样在 `REPEATABLE READ READ ONLY` 事务中只读重建并比对全部物理列（含 `path_codes`），核对源组织、闭包、schema 代际、墓碑、处理版本、Outbox 凭据及孤立记录。
历史完成凭据可指向较早版本，不能指向未完成的更高版本；核验失败后须重新全量检查。
[核验测试](test-integration/organization/verification/verification.integration.test.ts) · [组织维护](../../docs/releases/data-maintenance.md#document-全量重建)

## Internal 搜索与详情

用户与组织的 Internal 搜索和详情只读当前 schema 的可见已发布文档，允许发布延迟，无需联查源表、管理模型或执行全量覆盖检查。
详情接口无可读文档时返回 404（表示当前目录中无可读记录，对象可能尚未发布或已删除）；读取损坏文档或查询失败返回 503。

两类搜索共享窄行延迟关联与结果编排。分页先从精确匹配集合取主键与排序标量，同一语句计算精确总数，仅按本页主键回表取所选列，空页仍带总数。默认与纯标量选择不读取 JSONB。整选纯净公开子树直接复用；用户仅选 `employments.roles` 时只读取 Global Role 槽和当前 Client 槽（含键存在性与类型），选择完整任职时在外层数组浅拼角色，顺序为 Client Role、Global Role。

搜索信任发布校验、数据库 `CHECK` 与全列 verifier，查询故障、墓碑泄漏、所读顶层列或角色槽结构异常、裁剪遇到异常容器均返回 `503`。两类精确详情读取并严格校验完整发布行。应用准入与 Subject Facts 消费同样严格校验权威发布行。

`@iam/filter-engine` 从公开 schema 派生 Filter 校验，先检查语言预算再解析，随后编译参数化 SQL。目录仓储按路径下推：

1. 根标量直接使用独立列，`in` 使用无长度修饰的数组参数。详情使用带 `WHERE search_visible` 的用户 `(username, user_id)` 与组织单列 `(code)` 局部索引定位，最多读取两行以检出歧义。
2. 高频组织子树及角色按 `text[]` GIN 候选下推，随后按同一作用域精确复核。每个候选用户在任职循环外提取一次 Global Role 与当前 Client 槽，仅含角色条件的任职 `exists` 可跳过读取 `public_employments`。
3. 用户长尾嵌套条件用 `public_employments @? ($param::jsonpath)` 走 `jsonb_path_ops` GIN 候选加速，单叶 `in` 最多 50 值，始终保留精确复核。跨树责任的路径不用任职组织的倒排数组。应用准入按 Subject Identifier 点查和严格校验权威列。全列 PostgreSQL 核验独立检测衍生数组漂移。

[搜索契约](../contracts/src/document-search.ts) · [Filter 引擎入口](../filter-engine/src/index.ts) · [Internal API 接入](../../docs/guides/internal-api.md)

### #518 查询计划与容量基准

使用 `pnpm test:integration -- --file packages/documents/test-integration/user/query/user-document-v2-plan.integration.test.ts` 复跑。测试在隔离库的 `LOGGED` 表上分别写入 12,000 条活文档和 36,000 条墓碑。活文档包含五级组织路径及组织和岗位自定义属性。日志包含普通 GIN 和 `WHERE search_visible` 局部 GIN 下的批量初次写入耗时、`pg_current_wal_lsn()` 差值、索引字节和查询 shared buffers。

PostgreSQL 18.4 单次独立运行记录如下。写入时间覆盖 SQL 批次，WAL 计数取集群 LSN，后台活动与检查点会影响测量。

| 物理写入                  | 普通 GIN     | 局部 GIN     |
| ------------------------- | ------------ | ------------ |
| User Document             | 565 ms       | 460 ms       |
| User Document WAL         | 79,691,776 B | 54,525,952 B |
| Organization Document     | 286 ms       | 265 ms       |
| Organization Document WAL | 28,559,440 B | 22,439,256 B |

| GIN 索引列                         | 普通字节  | 局部字节  | 普通 generic buffers | 局部 generic buffers |
| ---------------------------------- | --------- | --------- | -------------------- | -------------------- |
| `user_document.org_path_codes`     | 3,325,952 | 2,269,184 | 92                   | 15                   |
| `user_document.role_keys`          | 1,908,736 | 843,776   | 21                   | 21                   |
| `user_document.public_employments` | 8,847,360 | 8,650,752 | 240                  | 163                  |
| `organization_document.path_codes` | 3,325,952 | 2,269,184 | 26                   | 15                   |

在这一墓碑比例下，局部 GIN 对角色索引空间、路径查询和写入 WAL 有明显收益。任职 JSONB GIN 主要由活文档负载决定，体积差距较小。执行计划测试保留这组对比，当前迁移继续使用首批索引。

同一测试在 PostgreSQL 18.4 用正式 Worker 批量入口更新迁移占位行。每种文档发布 400 条活文档和 1,200 条墓碑，另有 4 条公共祖先组织文档，批次上限 100。计时覆盖源快照读取、拆列、字节分批、`ON CONFLICT` 发布和同事务回执。用户侧还执行后处理的 PostgreSQL 工作，Redis Facts 与 Subject Access 外部调用使用测试替身。

| Worker 批量发布       | 普通 GIN                 | 局部 GIN                 |
| --------------------- | ------------------------ | ------------------------ |
| User Document         | 500 ms / 6,782,976 B WAL | 474 ms / 7,512,064 B WAL |
| Organization Document | 722 ms / 3,858,432 B WAL | 629 ms / 2,736,128 B WAL |

用例同时输出实际发布后的索引大小。上述采样用于比较沙箱内的读写路径，生产维护窗口的估算还要计入真实队列、Redis 后处理和现场负载。
