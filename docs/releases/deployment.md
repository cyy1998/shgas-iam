# 部署与发布

适用于首次部署（含空库初始化）、常规更新、前端独立回退与定向停止。近期 2026-11 批次的协调升级与历史审计清洗见[2026-11 临时升级笔记](upgrading-2026-11.md)；本地源码开发见 [README.md](../../README.md#快速开始)。

## 部署输入

从 [生产环境模板](../../docker/.env.prod.example) 准备每台主机私有的 `docker/.env`（Compose 解析会校验所选文件全部必填项；用 `config --quiet` 校验而不泄露秘密）。

| 编排                                                                | 服务与部署要求                                                                                                        |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [compose.prod.data.yaml](../../docker/compose.prod.data.yaml)       | PostgreSQL primary、两个 replica、Redis；replica 默认与 primary 同端口，分主机部署或改端口                            |
| [compose.prod.apps.yaml](../../docker/compose.prod.apps.yaml)       | Auth API、SSO API、Integration API、Admin API、SSO、Admin、两个独立 Worker 与 Gateway API；dashboard 用 `ops` profile |
| [compose.prod.gateway.yaml](../../docker/compose.prod.gateway.yaml) | APISIX、etcd 与初始化服务                                                                                             |
| [compose.prod.ops.yaml](../../docker/compose.prod.ops.yaml)         | 独立一次性 Ops CLI（使用 `docker/.env.ops`，不启动业务或数据服务）                                                    |

- **连接与密钥核对**：Redis 客户端使用 `IAM_<APP>_REDIS_URL`（应用共享 `IAM_REDIS_URL`，Ops 独立 `IAM_OPS_REDIS_URL`），格式 `redis://[user:pass@]host[:port][/db]`（凭据特殊字符须百分号编码，且密码与服务端 `REDIS_PASSWORD` 匹配）。Auth API 与 SSO 前端的 SM2 公私钥及 `kid` 须配对；SSO API 内外网 origin、Gateway host 与 OIDC Client 须一致；Gateway 须独立只读 PG 账号与 APISIX Admin 凭据（见[网关管理](apisix-gateway-release.md)）。
- **生产 APISIX 配置文件**须先在网关宿主机准备好，并在 `docker/.env` 中显式填写 `APISIX_CONFIG_PATH`（建议使用绝对路径）。缺少此变量时 Compose 解析失败。挂载源须是已存在的文件，Compose 不会为错误路径创建目录。配置要求见[网关管理](apisix-gateway-release.md#服务与首次配置)。
- **前端构建输入**：Admin 使用 `IAM_ADMIN_WEB_*`，SSO 使用 `IAM_SSO_WEB_*`（构建时写入静态资源，变更须重建对应镜像；代理构建按需传 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`，容器访问宿主代理用 `host.docker.internal`）。
- **短信挑战配置**：首次部署和升级均须为全部 Auth API 副本预先配置同一份独立 `IAM_AUTH_API_SMS_OTP_PEPPERS_JSON`。策略参数、密钥轮换与 SSO 协同切换见[短信挑战配置](authentication-and-session.md#短信挑战配置)。

本地开发 Compose 默认挂载仓库内的 APISIX 配置。发布开发 manifest 时，从示例准备自己的 `variables.json`，再按网关手册试运行并发布。[开发 APISIX 配置](../../docker/gateway/apisix.dev.yaml) · [开发发布变量 JSON](../../docker/gateway/iam.dev.variables.example.json) · [网关发布步骤](apisix-gateway-release.md#发布配置)

应用内部参数由各应用提供默认值。已有部署若使用自定义批量大小、超时等参数，请在部署自己的 Compose 覆盖文件中通过对应服务的 `environment` 显式传入，或用 `compose run -e` 为一次性 Ops 命令指定。

## 日志与监控

IAM 后端 API、Worker 与 Ops CLI 将脱敏结构化 JSON 日志写入 stdout/stderr。后端将 `requestId` 与上游提供的 `traceId` 透传至日志与适用的业务审计。管理后台提供业务审计查询，可从详情复制关联 ID。

由外部统一监控平台采集、存储、展示日志并配置告警。验收时经正式入口发起一条受控请求，在平台上按时间窗口、`sourceApp` 与 `requestId` 查到对应日志。请求携带有效追踪头时，同时核对 `traceId`。网关侧的请求关联与脱敏要求见[网关数据面检查](apisix-gateway-release.md#数据面检查)。

### 退役旧观测项目

从自建观测栈升级时，业务项目重建后，`iam-service-observability` 的 Alloy、Grafana 和 Loki 容器仍会运行，Alloy 仍可访问宿主 Docker socket。先按上一段核验外部采集与告警，再在观测宿主机使用留存的旧 Compose 文件和私有 env 定向停止三个服务。下面的路径须指向实际留存的文件。

```bash
docker compose -p iam-service-observability --env-file /path/to/old/.env \
  -f /path/to/old/compose.prod.observability.yaml stop alloy grafana loki
```

再次发起受控请求，确认外部平台独立采集正常后，定向移除已停止的容器。

```bash
docker compose -p iam-service-observability --env-file /path/to/old/.env \
  -f /path/to/old/compose.prod.observability.yaml rm -f alloy grafana loki
```

核对该项目已无上述容器，保留宿主数据目录、持久卷和受控的旧配置供历史留存与恢复。

## 一次性 Ops 维护环境

从 [Ops 模板](../../docker/.env.ops.example) 准备私有 `docker/.env.ops`，将 `IAM_OPS_IMAGE` 设为与目标应用同版本镜像，仅填本次命令所需的 `IAM_OPS_*` 变量（不提交 Git 或打入镜像）：

```bash
docker compose --env-file docker/.env.ops -f docker/compose.prod.ops.yaml config --quiet
docker compose --env-file docker/.env.ops -f docker/compose.prod.ops.yaml pull ops
docker compose --env-file docker/.env.ops -f docker/compose.prod.ops.yaml run --rm --no-deps -T ops --help
```

源码构建时将 `pull ops` 替换为 `build ops`。仅通过 `run --rm --no-deps` 执行一次性任务，**严禁对局部 Ops Compose 执行 `down`**；跨主机维护须填实际可达的 PG/Redis 地址。`backfill` 与部分 `repair` 仅登记或唤醒，仍须等待匹配版本的 consumer 收敛并执行独立 `verify`。

## 首次部署

仅适用于空库新环境；已有数据库按[常规更新](#常规更新)或[临时升级笔记](upgrading-2026-11.md)操作。

1. **启动数据层与网关底座**：在对应主机仅启动分配的服务，确认 PG/Redis 可连通且 APISIX 管理面仅限管理网：

   ```bash
   docker compose --env-file docker/.env -f docker/compose.prod.data.yaml config --quiet
   docker compose --env-file docker/.env -f docker/compose.prod.data.yaml up -d postgres-primary redis
   docker compose --env-file docker/.env -f docker/compose.prod.gateway.yaml config --quiet
   docker compose --env-file docker/.env -f docker/compose.prod.gateway.yaml up -d apisix
   ```

2. **执行数据库迁移**：通过安全环境提供 `DATABASE_URL` 运行正式迁移（Compose 不自动迁移；失败须查明原因，禁 `db:push` 或删 migration journal）：

   ```bash
   pnpm install --frozen-lockfile && pnpm --filter @iam/db db:migrate
   ```

3. **启动应用与后台服务**（保持公共流量关闭）：

   ```bash
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml config --quiet
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml up -d \
     auth-api sso-api integration-api admin-api worker-user-document worker-organization-document sso admin gateway-api
   ```

4. **空库首次初始化**：准备置于 Git 与镜像之外的私有 UTF-8 JSON（含 `admin`、`organization`、`position`、`adminRoleName` 及 `clients` [`iam`/`iam-admin`/`gds`]），并通过临时环境变量注入 `IAM_INITIAL_ADMIN_PASSWORD` 与三组 `IAM_INITIAL_{IAM,ADMIN,GDS}_{CLIENT,SSO}_SECRET`。保持公共流量关闭、允许匹配版本的两类 Worker 消费，按序执行：

   ```bash
   pnpm --filter @iam/ops iam-ops initialize source --input "$IAM_INITIAL_INPUT_FILE"
   # 等待两类 Worker 发布完成
   pnpm --filter @iam/ops iam-ops initialize access --input "$IAM_INITIAL_INPUT_FILE"
   pnpm --filter @iam/ops iam-ops organization-document verify
   ```

   使用一次性 Ops 容器时将 JSON 只读挂载并以 `compose run -e 变量名` 显式传入凭据。`initialize source` 在单事务创建初始对象并登记构建（相同输入可重跑且保留已有密码/凭据，事实冲突则报错）；`initialize access` 核对 PG Document 与 Redis Facts 后仅补齐缺失屏障（遇 `*-pending` 待 Worker 收敛后重试）。

5. **发布网关路由并放流**：按[网关管理](apisix-gateway-release.md)发布目标环境配置，经受限入口通过[完成检查](#完成检查与回退)后开放公共流量。

## 常规更新

普通兼容更新不附带会话全清或全量重建；不兼容 schema、密钥轮换或读模型升级走各自专题手册。

1. **备份与切流**：备好目标镜像与兼容回退镜像/配置（涉及持久数据先做可恢复备份）；经网关与调度切走受影响流量并排空在途请求。
2. **拉取、停旧与迁移**：更新 `docker/.env` 中镜像标签，停旧副本后执行兼容迁移（以 `auth-api`、`admin-api` 为例；源码构建用 `build` 替 `pull`）：

   ```bash
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml config --quiet
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml pull auth-api admin-api
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml stop auth-api admin-api
   ```

3. **重建并核验**：

   ```bash
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml up -d --no-deps --force-recreate auth-api admin-api
   docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml ps auth-api admin-api
   ```

   完成[完成检查与回退](#完成检查与回退)核验后恢复流量。

## Admin 协调更新和回退

跨越移除 `systemLog` 的版本时，在同一发布窗口切流排空 Admin。新版 Admin 会拒绝旧版 Admin API 为完整管理员返回的能力摘要，相关受保护页面会进入 403。

1. 先升级所有 `admin-api` 副本，确认负载均衡入口仅指向新版副本，再发布新版 `admin` 并刷新静态资源缓存。
2. 放流前经实际入口以完整管理员（`iam:admin`）登录，确认能力摘要请求成功、`visibleModules` 已移除 `systemLog`，并打开受保护的业务审计页。
3. 配对回退时先切流排空，恢复旧版 `admin` 并刷新缓存，再回退所有 `admin-api` 副本。以完整管理员核对旧版能力摘要和受保护页面后恢复流量。

## 独立更新和回退前端

前后端契约兼容时可独立更新前端。下面以 `admin`（`IAM_ADMIN_IMAGE`）为例。更新 SSO 时使用服务名 `sso` 和 `IAM_SSO_IMAGE`。

```bash
docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml config --quiet
docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml pull admin
docker compose --env-file docker/.env -f docker/compose.prod.apps.yaml up -d --no-deps --no-build --force-recreate admin
```

源码发布将 `pull` 换 `build`。经实际入口刷新子路径深链接，核对登录回跳、HTML `Cache-Control: no-store`、成功返回的哈希静态资源长期缓存，以及缺失资源返回 404 和 `Cache-Control: no-store`。回退时用上一版本保存的镜像与 env 执行同一 `up -d --no-deps --no-build --force-recreate` 并核验。

## 完成检查与回退

| 检查       | 通过条件                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 服务与依赖 | 目标副本镜像与配置匹配且稳定运行；三个公共后端 `/ready` 通过 PG/Redis 检查，Worker 健康检查正常（Gateway `/health` 仅查 HTTP） |
| 受影响功能 | 经正式入口验证前端加载、路由抵达正确后端、有效登录/授权成功且无效身份被拒绝                                                    |
| 专项核验   | 触及网关、密钥或数据时满足对应手册标准，日志接入按[日志与监控](#日志与监控)核验                                                |

**回退红线**：回退前先切流排空并确认旧版兼容当前 schema、读模型、协议状态与密钥集合。若新版已改写格式、写入旧版无法解析的数据或签发新 key Token，**禁止直接回退镜像**——优先在维护窗口修复新版，确需回退须整体恢复相互匹配的旧制品、配置与一致数据备份，并另行处理备份后的业务变更与撤销；**严禁通过恢复登录态备份重新启用已撤销会话**。

## 定向停止

`data`、`apps`、`gateway` 共用 `iam-service-prod` project（拆文件不隔离生命周期）：日常仅对指定服务执行 `stop`/`rm`，**严禁对部分文件执行 `up --remove-orphans` 或 `down`**。确需整机停项目时同时加载全部文件（不删除持久化数据卷）：

```bash
docker compose --env-file docker/.env \
  -f docker/compose.prod.data.yaml -f docker/compose.prod.apps.yaml -f docker/compose.prod.gateway.yaml down
```
