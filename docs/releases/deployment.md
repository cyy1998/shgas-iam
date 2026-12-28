# 部署与发布

适用于首次部署（含空库初始化）、常规更新、前端独立回退与定向停止。操作前阅读[运维通用约定](ops-conventions.md)。本地源码开发见[快速开始](../../README.md#快速开始)。

## 部署输入

从 [生产环境模板](../../docker/.env.prod.example) 准备每台主机私有的 `docker/.env`（Compose 解析会校验所选文件全部必填项；用 `config --quiet` 校验而不泄露秘密）。

| 编排                                                                | 服务与部署要求                                                                                                      |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [compose.prod.data.yaml](../../docker/compose.prod.data.yaml)       | PostgreSQL primary、两个 replica、Redis；replica 默认与 primary 同端口，分主机部署或改端口                          |
| [compose.prod.apps.yaml](../../docker/compose.prod.apps.yaml)       | Auth API（外网/内网）、SSO API（外网/内网）、Integration API、Admin API、SSO、Admin、两个独立 Worker 与 Gateway API |
| [compose.prod.gateway.yaml](../../docker/compose.prod.gateway.yaml) | APISIX、etcd 与初始化服务                                                                                           |
| [compose.prod.ops.yaml](../../docker/compose.prod.ops.yaml)         | 独立一次性 Ops CLI（使用 `docker/.env.ops`，不启动业务或数据服务）                                                  |

- Redis 客户端使用 `IAM_<APP>_REDIS_URL`。应用共享 `IAM_REDIS_URL`，Ops 独立使用 `IAM_OPS_REDIS_URL`。格式为 `redis://[user:pass@]host[:port][/db]`，凭据特殊字符须百分号编码，密码须与服务端 `REDIS_PASSWORD` 匹配。
- 每个入口的 Auth API 与 SSO API 分别配置单一 `IAM_AUTH_API_SSO_ORIGIN` 和 `IAM_SSO_API_SSO_ORIGIN`，与 APISIX `http_host` 路由及 OIDC Client 保持一致。多入口部署为每个入口运行同镜像独立容器实例。
- Gateway 使用独立只读 PG 账号与 APISIX Admin 凭据。将 `IAM_GATEWAY_ENV` 设为目标环境标识，见[网关管理](apisix-gateway-release.md)。
- Auth API 通过 `GET /auth/login-credential-key` 发布现役 SM2 公钥。先逐入口核验 `GET /api/iam/auth/login-credential-key`，再上线按需取钥的 SSO。后续执行 [SM2 双槽轮换](authentication-and-session.md#sm2-双槽轮换)时无需重建 SSO。
- **生产 APISIX 配置文件**须先在网关宿主机准备好，并在 `docker/.env` 中显式填写 `APISIX_CONFIG_PATH`（建议使用绝对路径）。缺少此变量时 Compose 解析失败。挂载源须是已存在的文件，Compose 不会为错误路径创建目录。配置要求见[网关管理](apisix-gateway-release.md#服务与首次配置)。
- **前端构建输入**：Admin 使用 `IAM_ADMIN_WEB_*`，SSO 使用 `IAM_SSO_WEB_*`（构建时写入静态资源，变更须重建对应镜像；代理构建按需传 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`，容器访问宿主代理用 `host.docker.internal`）。
- **短信挑战配置**：首次部署和升级均须为全部 Auth API 副本预先配置同一份独立 `IAM_AUTH_API_SMS_OTP_PEPPERS_JSON`。策略参数、密钥轮换与 SSO 协同切换见[短信挑战配置](authentication-and-session.md#短信挑战配置)。

### 生产镜像

| 镜像变量            | Dockerfile                    | 运行入口                                                                                     |
| ------------------- | ----------------------------- | -------------------------------------------------------------------------------------------- |
| `IAM_BACKEND_IMAGE` | `apps/iam-backend/Dockerfile` | 用 `command: ["auth"]` 选择角色，可选 `auth`、`sso`、`integration`、`admin`、`worker`、`ops` |
| `IAM_GATEWAY_IMAGE` | `apps/gateway/Dockerfile`     | 入口固定为 `gateway`，无需指定 `command`                                                     |
| `IAM_SSO_IMAGE`     | `apps/sso/Dockerfile`         | SSO 静态站点                                                                                 |
| `IAM_ADMIN_IMAGE`   | `apps/admin/Dockerfile`       | Admin 静态站点                                                                               |

同一版本的后端服务统一配置 `IAM_BACKEND_IMAGE`。每台宿主机只需拉取一次该镜像。源码发布时选择任一后端服务构建一次，其余后端服务直接使用同一镜像。各服务在启动时注入自身配置。

升级时同步替换 Compose 覆盖文件中的旧命令。后端只接受角色名，省略命令会显示 Ops 帮助。回退时配套恢复同版本的镜像和编排。SSO 与 Admin 默认构建 `runner`，由 Nginx 提供站点。[SHRQ 离线 CI](shrq-ci-and-ops.md) 选择 `--target asset`，产物交给外部网关发布，不能直接替换此处的常驻站点。

### Compose 覆盖配置

为需显式传入容器的自定义配置建立部署专用的 Compose 覆盖文件，在目标服务的 `environment` 中声明变量。执行 `docker compose` 时按顺序用 `-f` 加载基础文件与覆盖文件，先运行 `config --quiet`，再重建目标服务。一次性 Ops 命令可用 `compose run -e` 传入变量。

## 日志与监控

IAM 后端 API、Worker 与 Ops CLI 将脱敏结构化 JSON 日志写入 stdout/stderr。后端将 `requestId` 与上游提供的 `traceId` 透传至日志与适用的业务审计。管理后台提供业务审计查询，可从详情复制关联 ID。

由外部统一监控平台采集、存储、展示日志并配置告警。验收时经正式入口发起一条受控请求，在平台上按时间窗口、`sourceApp` 与 `requestId` 查到对应日志。请求携带有效追踪头时，同时核对 `traceId`。网关侧的请求关联与脱敏要求见[网关数据面检查](apisix-gateway-release.md#数据面检查)。

## 一次性 Ops 维护环境

从 [Ops 模板](../../docker/.env.ops.example) 准备私有 `docker/.env.ops`，将 `IAM_BACKEND_IMAGE` 设为目标应用正在运行的发布镜像。仅填本次命令所需的 `IAM_OPS_*` 变量。Compose 通过 `/opt/shgas-iam/ops` 启动 `ops` 角色，服务名后直接填写子命令。

```bash
docker compose --env-file docker/.env.ops -f docker/compose.prod.ops.yaml config --quiet
docker compose --env-file docker/.env.ops -f docker/compose.prod.ops.yaml pull ops
docker compose --env-file docker/.env.ops -f docker/compose.prod.ops.yaml run --rm --no-deps -T ops --help
```

本机已有目标发布镜像时可直接运行。源码构建时用 `build ops` 替换 `pull ops`。仅通过 `run --rm --no-deps` 执行一次性任务，**严禁对局部 Ops Compose 执行 `down`**；跨主机维护须填实际可达的 PG/Redis 地址。`backfill` 与 `repair` 仅登记任务或重放死信，仍须等待匹配版本的 consumer 收敛并执行独立 `verify`。

从 BullMQ 切换至 pg-boss 须按[文档维护窗口](data-maintenance.md#目录文档-v2-维护窗口)停流。应用与文档队列使用同一 PostgreSQL 主库。每个文档 Worker 除业务连接池外还需为 pg-boss 预留 2 个连接和 1 个监听会话。

## 首次部署

空库新环境按以下步骤部署。已有数据库按[常规更新](#常规更新)操作。

1. **启动数据层与网关底座**：在对应主机仅启动分配的服务，确认 PG/Redis 可连通且 APISIX 管理面仅限管理网：

   ```bash
   docker compose --env-file docker/.env -f docker/compose.prod.data.yaml config --quiet
   docker compose --env-file docker/.env -f docker/compose.prod.data.yaml up -d postgres-primary redis
   docker compose --env-file docker/.env -f docker/compose.prod.gateway.yaml config --quiet
   docker compose --env-file docker/.env -f docker/compose.prod.gateway.yaml up -d apisix
   ```

2. **执行数据库迁移**：通过安全环境提供 `DATABASE_URL` 运行正式迁移（Compose 不自动迁移；失败须查明原因，禁 `db:push` 或删 migration journal）；使用发布镜像时也可通过一次性 Ops 容器执行 `ops db migrate`（见 [SHRQ 离线 CI 与运维](shrq-ci-and-ops.md#运行-ops)）：

   ```bash
   pnpm install --frozen-lockfile && pnpm --filter @iam/backend db:migrate
   ```

3. **启动应用与后台服务**。保持公共流量关闭，按宿主机选择需运行的服务。使用发布镜像时拉取所需镜像，源码发布时改用 `build`。以下命令适用于运行全部应用的主机。

   ```bash
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml config --quiet
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml pull auth-api sso admin gateway-api
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml up -d --no-build \
     auth-api auth-api-internal sso-api sso-api-internal integration-api admin-api worker-user-document worker-organization-document sso admin gateway-api
   ```

4. **空库首次初始化**：准备置于 Git 与镜像之外的私有 UTF-8 JSON（含 `admin`、`organization`、`position`、`adminRoleName` 及 `clients` [`iam`/`iam-admin`/`gds`]），并通过临时环境变量注入 `IAM_INITIAL_ADMIN_PASSWORD` 与三组 `IAM_INITIAL_{IAM,ADMIN,GDS}_{CLIENT,SSO}_SECRET`。保持公共流量关闭、允许匹配版本的两类 Worker 消费，按序执行：

   ```bash
   pnpm --filter @iam/backend iam-ops initialize source --input "$IAM_INITIAL_INPUT_FILE"
   # 等待两类 Worker 发布完成
   pnpm --filter @iam/backend iam-ops user-document verify-postgres
   pnpm --filter @iam/backend iam-ops organization-document verify
   ```

   使用一次性 Ops 容器时将 JSON 只读挂载，以 `compose run -e 变量名` 注入凭据。`initialize source` 在单事务创建初始对象，提交后依次登记用户与组织文档回填。相同输入可重跑并保留已有密码及凭据，事实冲突时命令报错。保持停流，直到两种核验均返回 `status=passed` 且以 0 退出。

   在初始化 JSON 的 Custom SSO 配置中填写 `callbackEndpoints`。为 `iam` 登记各入口的 `/portal/sso/callback`，为 `iam-admin` 登记各入口的 `/iam-admin/sso/callback`。向对应网关路由交付与初始化一致的 SSO Secret。

5. **发布网关路由并放流**：按[网关管理](apisix-gateway-release.md)发布目标环境配置，经受限入口通过[完成检查](#完成检查与回退)后开放公共流量。

## 常规更新

普通兼容更新不附带会话全清或全量重建；不兼容 schema、密钥轮换或读模型升级走各自专题手册。

首次将存量 SSO Secret 转为摘要前，按 [SSO 客户端密钥切换](authentication-and-session.md#sso-客户端密钥切换) 向迁移进程提供与 Admin API、SSO API 一致的 pepper 配置。

1. **备份与切流**：备好目标镜像与兼容回退镜像/配置（涉及持久数据先做可恢复备份）；经网关与调度切走受影响流量并排空在途请求。
2. **拉取、停旧与迁移**：更新 `docker/.env` 中镜像标签，停旧副本后执行兼容迁移（以 `auth-api` 和 `admin-api` 为例。两者共用 `IAM_BACKEND_IMAGE`，拉取一份即可。源码构建用 `build` 替换 `pull`）：

   ```bash
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml config --quiet
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml pull auth-api
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml stop auth-api admin-api
   ```

3. **重建并核验**：

   ```bash
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml up -d --no-deps --no-build --force-recreate auth-api admin-api
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml ps auth-api admin-api
   ```

   完成[完成检查与回退](#完成检查与回退)核验后恢复流量。

### 切换到账号访问版本

从 Redis 会话版本升级时，按[切换到 PostgreSQL 会话存储](authentication-and-session.md#切换到-postgresql-会话存储)停流、迁移并清理旧键。

从旧账号访问机制升级时，先停流并排空旧后端和 Worker，再应用迁移并启动匹配版本。迁移为现有用户建立访问版本，旧格式的会话上下文无法通过新版检查，用户须重新登录。放流前清理旧版无 TTL 缓存键（`cache:client:*`、`client-snapshot:v1:*`、`subject-access:v1:*`、`user-document:subject-facts:*`），避免旧明文 Internal API Secret 滞留 Redis 持久化数据，随后经受控入口验证新登录、应用授权及旧会话拒绝。回退到依赖旧表和运行状态的版本时，按[完成检查与回退](#完成检查与回退)处理。

### 切换 Custom SSO 回调

1. 切走受影响入口的流量，排空在途授权。迁移前核对使用旧托管回调的 Client。若 `validRedirectUrls` 使用通配主机，先用实际使用的主机替换通配项，否则迁移会拒绝执行。
2. 应用迁移。原业务回调转为单项 `callbackEndpoints`。迁移按原落地 origin 为旧托管回调生成完整地址，Portal 和 Admin 使用各自子路径，其他应用保留原 `/sso/callback` 路径作为应用回调。没有 SSO Secret 的 Custom SSO Client 会获得新凭据。
3. 部署匹配版本的后端、Admin 与网关插件。将原先代理到 IAM `GET /sso/callback` 的路由替换为应用后端或 APISIX 终止路由。多个 Client 共用原 Host 和路径时，为它们登记不同回调路径并分别发布路由。
4. 按[网关管理](apisix-gateway-release.md#iam-路由与代理配置)发布配置。为每个兑换方注入对应 Client 的当前 SSO Secret。逐入口核验 Portal、Admin 和受影响业务应用的授权、兑换和落地，再恢复流量。

## 独立更新和回退前端

前后端契约兼容时可独立更新前端。下面以 `admin`（`IAM_ADMIN_IMAGE`）为例。更新 SSO 时使用服务名 `sso` 和 `IAM_SSO_IMAGE`。

```bash
docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml config --quiet
docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml pull admin
docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml up -d --no-deps --no-build --force-recreate admin
```

源码发布将 `pull` 换 `build`。经实际入口刷新子路径深链接，核对登录回跳、HTML `Cache-Control: no-store`、成功返回的哈希静态资源长期缓存，以及缺失资源返回 404 和 `Cache-Control: no-store`。回退时用上一版本保存的镜像与 env 执行同一 `up -d --no-deps --no-build --force-recreate` 并核验。

## 完成检查与回退

| 检查       | 通过条件                                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 服务与依赖 | 目标副本镜像与配置匹配且稳定运行；Auth、SSO、Integration 与 Admin API 的 `/ready` 通过 PG/Redis 检查，Worker 健康检查正常。Gateway `/health` 检查 HTTP |
| 受影响功能 | 经正式入口验证前端加载、路由抵达正确后端、有效登录/授权成功且无效身份被拒绝                                                                            |
| 专项核验   | 触及网关、密钥或数据时满足对应手册标准，日志接入按[日志与监控](#日志与监控)核验                                                                        |

**回退红线**：回退前先切流排空并确认旧版兼容当前 schema、读模型、协议状态与密钥集合。若新版已改写格式、写入旧版无法解析的数据或签发新 key Token，**禁止直接回退镜像**——优先在维护窗口修复新版，确需回退须整体恢复相互匹配的旧制品、配置与一致数据备份，并另行处理备份后的业务变更与撤销；**严禁通过恢复登录态备份重新启用已撤销会话**。

## 定向停止

`data`、`apps`、`gateway` 共用 `iam-service-prod` project（拆文件不隔离生命周期）：日常仅对指定服务执行 `stop`/`rm`，**严禁对部分文件执行 `up --remove-orphans` 或 `down`**。确需整机停项目时同时加载全部文件（不删除持久化数据卷）：

```bash
docker compose --env-file docker/.env \
  -f docker/compose.prod.data.yaml -f docker/compose.prod.apps.yaml -f docker/compose.prod.gateway.yaml down
```
