# Internal API 接入（目录搜索与委托）

先按[应用与凭据](shared-conventions.md#应用与凭据)准备本应用的 Internal API Secret，在请求头传 `apikey` 经 APISIX 访问 `/api/iam/internal/*`（目标 Client 须启用且未删除）。

完整请求/响应字段、分页参数、`select`/`sort` 枚举、查询预算与错误码以受控非生产环境的 Integration API OpenAPI 为准；本页聚焦调用语义、Filter DSL 避坑与委托 fail-closed 处理。

## 调用方身份

`GET /api/iam/internal/authz` 对应 Integration API 的 `GET /internal/authz`。认证成功时，响应体仍为 `{"code":200,"message":"success","data":true}`。将响应头 `X-Client-Info` 按标准 Base64 解码，再按 UTF-8 解析 JSON。身份只包含以下字段。

```json
{ "version": 1, "clientCode": "purchase", "clientName": "采购服务" }
```

鉴权响应设置 `Cache-Control: no-store`。缺少密钥、密钥无效或应用已禁用、已删除时返回 `401`，不返回身份头。

业务上游仅信任经 [`iam-internal-auth` 路由](gateway.md#向上游传递调用方身份)转发的身份头。Base64 不提供签名，须限制上游直连和绕过该插件的其他入口。校验 `version` 后用 `clientCode` 判断应用权限，`clientName` 仅用于展示。

## 目录搜索与精确详情

| 能力     | 端点                                                               | 说明                                                  |
| -------- | ------------------------------------------------------------------ | ----------------------------------------------------- |
| 用户搜索 | `POST /api/iam/internal/users/search-dsl`                          | `items` 默认返回 `subjectIdentifier`、`username`      |
| 组织搜索 | `POST /api/iam/internal/organizations/search-dsl`                  | `items` 默认返回 `code`、`name`                       |
| 精确详情 | `GET /api/iam/internal/users/:username` / `organizations/:orgCode` | 返回完整公开 Document，与显式全选根字段的搜索单项一致 |

- **已发布视图与状态包含**：搜索与详情仅读已发布目录（不回源），包含未删除的启用、暂停与禁用对象（需过滤状态时显式筛选根字段 `status`）。详情无可读文档返回 `404`（可能尚未发布或已删除），用户与组织的精确详情都严格校验完整发布行，查询失败、文档损坏或精确键重复均返回 `503`。
- **请求体与校验**：两个 `/search-dsl` 均先认证。认证通过后，缺少请求体、空体、坏 JSON 或不符合搜索契约的请求返回 `422`。`{}` 是合法请求，使用默认字段查询全部可见文档并适用 500 条上限。
- **分页、裁剪与排序要点**：
  - `paginate` 省略或 `false` 时单次最多返回 500 条，超限或同时传 `page`/`pageSize` 返回 `422`；开启 `paginate: true` 后可翻页浏览全集（同次响应的列表与精确 `total` 来自同一快照，但跨页独立观察，不适合固定快照导出）。
  - 显式传 `select` 只返回所选路径（不自动补默认身份字段），自定义属性按 `customAttributes` 整对象选择（用户侧可选 `customAttributes`、`employments.organization.customAttributes`、`employments.position.customAttributes`）。v2 搜索按需读取所选列，整选的纯净子树直接复用。执行失败、超时、墓碑泄漏、所读顶层列或角色槽损坏、裁剪遇到异常容器均返回 `503`。整选子树的深层完整性由发布校验与离线全列核验保证。
  - `sort` 仅支持根级标量字段（最多 3 项，字符串按区分大小写字节序，null 置末尾，平局按内部 ID 升序）。

### Filter DSL 语义与避坑

支持 `and`、`or`、`not` 组合，标量用 `eq`/`in`，标量数组用 `containsAny`/`containsAll`，对象数组用 `exists: { path, where }`。省略 `filter` 查询全部可见文档；显式传 `null` 或 `{}` 返回 `422`。

- **同一元素作用域（`exists`）**：同一个 `where` 内的条件须由集合中**同一元素**满足。例如筛选“同一条有效任职既在 `ORG-A` 子树下又担任 `MANAGER` 岗位”：

```json
{
  "filter": {
    "exists": {
      "path": "employments",
      "where": {
        "and": [
          {
            "exists": {
              "path": "organization.path",
              "where": { "field": "code", "op": "eq", "value": "ORG-A" }
            }
          },
          { "field": "position.code", "op": "eq", "value": "MANAGER" }
        ]
      }
    }
  }
}
```

若拆成两个顶层 `exists`，则允许由不同任职分别满足。组织子树通过完整路径匹配 `code`（含组织自身及所有后代）。

- **路径写法区分**：独立组织搜索的路径在文档根，用 `exists.path = "path"`；用户任职中的组织用 `organization.path`；组织责任的目标组织用 `targetOrganization.path`。排除子树须用 `not` 包裹整个 `exists`。
- **空值与 `not` 语义陷阱**：空字段上的原子条件恒为 `false`，外层 `not` 取反后为 `true`——因此 `not (mobile eq "...")` 会命中没有手机号的用户；同理 `not exists(...)` 与 `exists(... where not ...)` 不等价。不支持模糊查询、直接查询 `null`/空集合或任意 JSON Path；字符串精确匹配且保留大小写与首尾空格。
- **角色可见性隔离**：用户搜索的过滤、计数、返回与详情统一仅可见当前认证 Client 的有效角色与任职上的有效全局角色（独立于 SSO 启用与披露配置）；无可见角色的任职返回 `roles: []`。

目录长期缺失或延迟时联系运维按[数据维护](../releases/data-maintenance.md)核验与修复。

## 应用委托（M2M）

委托按认证 Client 严格隔离，仅确定直接代办人，业务系统仍须自行校验代办人的登录与业务操作权限。

### 解析直接代办人

```http
POST /api/iam/internal/delegations/resolve
Content-Type: application/json
apikey: <Internal API Secret>

{"usernames":["alice","bob"],"orgCode":"ORG-A"}
```

`usernames` 为 1–100 个不重复准确用户名，使用同一观察时刻与数据库快照按输入顺序返回：

```json
{
  "code": 200,
  "message": "success",
  "data": [
    { "username": "alice", "delegateeUsername": "carol" },
    { "username": "bob", "delegateeUsername": null }
  ]
}
```

- **单跳与输入识别**：`null` 仅表示无当前生效委托，**不沿委托链递归**。用户或组织暂停、禁用仍可识别并解析已有委托；删除则视为不可识别。先筛选用户再解析委托时，需分两次调用（各批观察时点可能不同）。
- **Fail-Closed 整批失败**：格式错误返回 `422`，任一用户或组织不存在/已删除返回 `404`，命中多条委托（即使指向同一人）、存在自委托、引用损坏或依赖故障返回 `503`。**任何非 200 响应均为整批失败，严禁降级当作“无代办人”放行。** 结果不缓存。

### 管理本应用委托与写操作未知处理

- 创建：`POST /api/iam/internal/delegations/`（返回详情）；搜索：`POST /api/iam/internal/delegations/search`；修改/暂停/恢复/结束：`PATCH /api/iam/internal/delegations/:id`（返回 boolean）。仅可操作认证 Client 的记录。
- **写操作结果未知**：请求超时、断连或收到 `5xx` 时，写操作可能已在服务端提交——**先调用搜索接口核对实际状态，再决定是否补做，严禁盲目重试导致重复写入或冲突**。遇到期间冲突（闭区间端点相接亦算重叠）或已手动结束记录时，须先查明原因再处理。
