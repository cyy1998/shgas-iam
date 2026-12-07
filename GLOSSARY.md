# SHGAS IAM

本词汇表定义 IAM 的核心领域实体与易混概念，规范跨文档、代码与议题的统一命名。

## Language

### 目录文档与搜索

**User Document**:
按用户发布的目录事实，供用户搜索、精确详情与 SSO 资料交付共用，对外隐藏内部标识。
_Avoid_: User Profile Search Document, User Profile Base, protocol payload

**Organization Document**:
按组织发布的目录事实，包含组织属性与完整路径，供搜索与精确详情共用。
_Avoid_: Organization Search Document, organization source of truth

**Organization Path**:
从根组织（层级 1）到目标自身（距离 0）的有序祖先与自身节点路径，保留暂停或禁用祖先。
_Avoid_: ancestorCodes, ancestorDepths, storage path encoding

**Internal Role Visibility**:
已认证 Internal Client 可见的角色集合，含各有效任职上的全局角色与本应用角色，独立于 SSO 配置。
_Avoid_: cross-Client private role search, caller-selected client

**Directory Tombstone**:
已发布目录中标记对象已删除的带版本记录，与缺失文档或停用状态语义不同。
_Avoid_: missing document, disabled account, deleted source record

**Filter DSL**:
组合目录查询与准入条件的非空表达式；`exists` 内条件须由同一集合元素满足。
_Avoid_: generic query DSL, flattened relation filter

### 任职生命周期

**Employment**:
用户在某一组织担任某一岗位的一次不可重开任职期；返聘、重新任职或转岗均新建记录。
_Avoid_: reusable employment slot, Organization Responsibility Assignment, Role Assignment

**Open Employment**:
未结束且非历史墓碑的任职，包含未启用、启用与暂停三种状态。
_Avoid_: active employment, enabled employment

**Effective Employment**:
已启用且非历史墓碑的任职，是角色解析与对外资料交付的生效依据。
_Avoid_: Open Employment, enabled user employment

**Pending Employment**:
等待按日期自动启用的未启用开放任职，尚未生效。
_Avoid_: paused employment, ended employment, effective employment

**Employment Period**:
按北京时间自然日计算的左闭右开区间 `[startTime, endTime)`，两端可空。
_Avoid_: Employment Validity Period, Employment Lifecycle, actual lifecycle timestamps

**Primary Employment**:
管理员从用户开放任职中显式指定的主任职，每人至多一条，也可没有。
_Avoid_: required employment, automatically selected employment

**Legacy Employment Tombstone**:
旧管理入口删除任职留下的历史兼容记录，不参与任职、档案与授权计算。
_Avoid_: ended employment, inferred employment history

### 组织责任

**Organization Responsibility Type**:
存储在数据库、由完整管理员配置的组织责任种类目录，预置 `head` 与 `supervising`。`code` 创建后不可变，`name`、`description`、`displayOrder` 与 `assignmentCardinality`（`single` 或 `multiple`）可编辑，仅支持启用与停用而不可删除。
_Avoid_: Organization Responsibility Definition, Role Assignment

**Organization Responsibility Assignment**:
一条任职在业务有效期内为目标组织承担某类责任的非授权档案事实，目标可跨组织树。
_Avoid_: Employment, Role Assignment, Effective Role

**Open Organization Responsibility Assignment**:
启用或暂停且尚未结束的责任任命，均占用对应责任类型的名额。
_Avoid_: effective responsibility, enabled assignment

**Effective Organization Responsibility Assignment**:
有效期间内的启用责任任命，要求持有任职与目标组织自身均处于启用状态。
_Avoid_: Open Organization Responsibility Assignment, Role Assignment

### 角色与 HR 范围

**Effective Role**:
一条有效任职经有效分配直接或通过组合继承获得的去重角色事实。
_Avoid_: parsed role, assigned role

**Composite Role**:
显式创建、可跨 Client 包含其他角色形成无环授予图的组合形态角色（区别于仅授予自身的基本角色）。
_Avoid_: assignment template, Role Assignment

**Client Role**:
归属单个 Client 的角色，生效后仅所属 Client 可读取该角色事实。
_Avoid_: Global Role

**Global Role**:
由 IAM 统一管理、无 Client 归属且编码固定 `global:` 前缀的角色，各 Client 可在各自范围内读取。
_Avoid_: global administrator, automatic grant

**HR Administration Scope Root**:
承载 `iam:hr-admin` 有效角色的任职所在组织路径的一级根，其后代子树并集构成 HR 管理范围。
_Avoid_: nearest Company, role assignment target, primary-employment scope

**HR-Managed User**:
至少有一条开放任职位于当前 HR 管理范围内的未删除用户。
_Avoid_: all-employments-in-scope user, Effective-Employment-only user

### 应用委托

**Client Delegation**:
单个应用内，为委托人在指定组织及其当前后代子树范围内确定的直接代办人关系，不传递角色或权限。
_Avoid_: permission grant, role inheritance, impersonation

**Open Client Delegation**:
启用或暂停且尚未手动结束的委托，包含尚未开始与已自然到期的记录。
_Avoid_: Current Client Delegation, automatic delegation expiry

**Current Client Delegation**:
已启用且观察时刻处于闭区间业务期间内的委托，参与直接代办人解析。
_Avoid_: effective authorization, delegatee login permission

### 主体身份、会话与认证

**Subject Identifier**:
IAM 为用户分配的跨协议稳定、不透明公开身份标识（UUID），归属 IAM 身份域。
_Avoid_: OIDC-owned subject, protocol session ID, username

**IAM Entry**:
调用方选用的 IAM 内网或公网入口，决定同入口导航地址与 OIDC issuer。
_Avoid_: client network location, independent IAM tenant

**UserSession**:
用户一次 IAM 认证形成的根登录关系，拥有固定到期时间、原认证事实与主体访问代际。
_Avoid_: ClientSession, Principal Session, protocol Token, renewable login slot

**ClientSession**:
一个 UserSession 与一个 Client 之间至多一条的应用会话，可跨协议复用且期限受原根约束。
_Avoid_: Provider Session, OIDC Client Binding, protocol Token, per-protocol relationship

**Authentication Continuation**:
认证前服务端保留的原 Custom SSO 或 OIDC 授权请求，供认证后或复用有效根会话继续执行。
_Avoid_: post-login homepage, generic redirect, force-login query

**Temporary Login Restriction**:
统计窗口内登录失败过多后对新认证施加的临时限制，不影响已有会话与账号状态。
_Avoid_: blacklist, 黑名单, disabled account

### 应用接入与主体投影

**Client Maintenance**:
可恢复的应用维护状态，暂停在线协议流量，保留配置、原会话关系与绝对期限。
_Avoid_: configuration freeze, protocol disablement, maintenance bypass

**Client Runtime Snapshot**:
一次操作对 Client 通行状态、单协议配置与应用准入策略取得的同一点观察，不含凭据认证结果。
_Avoid_: live Client row, protocol config version, Client authentication result

**SSO Client Secret**:
Client 用于 OIDC Confidential 或 Custom SSO 业务兑换的协议凭据，与 Internal API 凭据独立。
_Avoid_: Internal API credential, Authorization Code, Session Token

**Internal API Client Secret**:
Client 用于服务间调用（目录查询、委托、Gateway 发布、OA 签名）的身份凭据，与 SSO 凭据独立。
_Avoid_: SSO Client Secret, APISIX Admin Key, ClientSession Token

**Gateway Local Session**:
IAM 为托管 Custom SSO 浏览器保存的 Token 及 ClientSession 关系，受根会话与当前规则约束。
_Avoid_: Independent Client Credential, third-party local session

**Subject Facts**:
各应用共享的、按 Subject Identifier 索引的已发布主体事实，来源于同版本 User Document。
_Avoid_: User Profile DTO cache, session payload, cached account status

**Subject Access**:
按可信主体的账号状态与访问版本，为单次业务操作判定访问许可。
_Avoid_: Subject Facts, protocol-specific blacklist

**Access Version**:
用于判断会话是否仍符合账号访问资格的版本。全量撤销访问资格时递增。
_Avoid_: session ID, document version

**Client Subject Projection**:
IAM 按当前披露规则向指定 Client 实际交付的主体资料，必含 Subject Identifier 且排除数据库主键。
_Avoid_: User Profile, session payload, mode-specific user info
