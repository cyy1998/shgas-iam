# SHRQ 离线 CI 与运维

在可出网的构建机准备依赖镜像，内网 Gitea 用同一镜像验证代码、构建并推送制品。部署和回退由维护者在发布环境执行。使用仓库生产 Compose 常驻站点时，按[部署与发布](deployment.md)操作。

## 配置 Gitea

为 `ci-build` Runner 准备 Git、Node.js 24、Docker 和 Buildx。Runner 必须能访问内网的 checkout 镜像仓库与 OCI Registry。以 UID/GID `1000:1000` 运行作业，使容器能写入检出目录和离线缓存。为发布任务预建可访问内网仓库的 Buildx builder。

Runner 容器统一在 `/srv/gitea-runner/.docker/config.json` 持久化登录内网 OCI Registry（`0600`、属主 `1000:1000`，容器环境变量 `DOCKER_CONFIG=/srv/gitea-runner/.docker`）。两个工作流直接继承该登录态，不再引用 `OCI_USER` / `OCI_TOKEN`，也不创建临时 `DOCKER_CONFIG` 或执行登录登出与清理。已运行节点补登或轮换 Token 时在宿主机执行：

```sh
OCI_USER="<内网制品库账号>"
printf 'Enter OCI_TOKEN: ' >&2
stty -echo; read -r OCI_TOKEN; stty echo; printf '\n' >&2
printf '%s\n' "${OCI_TOKEN}" | docker exec -i gitea-runner docker login 176.169.99.124:16030 -u "${OCI_USER}" --password-stdin
unset OCI_TOKEN
chmod 0600 /srv/gitea-runner/.docker/config.json
```

Buildx 通过独立的 `BUILDX_CONFIG` 查找已注册的 builder。

在仓库或组织 Variables 中用下表变量覆盖工作流默认值。切换 Registry 或命名空间时，也要更新两个完整的基础镜像引用。

| Gitea 变量                    | 默认值                                                       | 用途                     |
| ----------------------------- | ------------------------------------------------------------ | ------------------------ |
| `vars.SHRQ_REGISTRY`          | `176.169.99.124:16030`                                       | 登录、依赖底座与制品仓库 |
| `vars.SHRQ_IMAGE_NAMESPACE`   | `xxzx`                                                       | 依赖底座与制品命名空间   |
| `vars.SHRQ_OFFLINE_BUILDER`   | `shrq-offline`                                               | 发布使用的 Buildx 实例   |
| `vars.SHRQ_BUILDX_CONFIG`     | `/srv/gitea-runner/.docker/buildx`                           | Buildx 实例注册目录      |
| `vars.SHRQ_BUN_RUNTIME_IMAGE` | `176.169.99.124:16030/xxzx/upstream-bun-alpine:1.4.5-alpine` | 后端和 Gateway 运行镜像  |
| `vars.SHRQ_ASSET_BASE_IMAGE`  | `176.169.99.124:16030/xxzx/asset-base:c466979d534e`          | 前端静态资产基础镜像     |

## Stage 1 准备依赖底座

在仓库根目录运行 [deps-hash-12.mjs](../../scripts/deps-hash-12.mjs)。脚本只依赖 Node.js，按 POSIX 相对路径排序，将换行统一为 LF，逐项拼接路径、换行和内容，取 SHA-256 前 12 位小写十六进制字符。

- 根目录和各 workspace 的 `package.json` 只计入依赖、工作区和工具链字段。脚本递归按键名排序，单改脚本或描述不影响标签。
- `pnpm-workspace.yaml` 的 `packages` 列表支持精确目录和单层 `目录/*`。不支持的模式会终止计算。
- 其余输入包括 `pnpm-lock.yaml`、`pnpm-workspace.yaml`、`Dockerfile.deps`，以及存在的 `bun.lock`、`.npmrc`、`bunfig.toml`、`.husky/install.mjs` 和 `patches/**`。

仅当目标仓库缺少这个标签时，在已登录的可出网主机上执行以下命令。若使用自定义仓库，先按上表修改镜像前缀。

```sh
set -eu
deps_hash="$(node scripts/deps-hash-12.mjs)"
base="176.169.99.124:16030/xxzx/shgas-iam-build:$deps_hash"
docker buildx build --platform linux/amd64 --provenance=false --sbom=false \
  --tag "$base" --push -f Dockerfile.deps .
docker manifest inspect --insecure "$base" >/dev/null
```

[Dockerfile.deps](../../Dockerfile.deps) 使用 Node.js 24.22.3、pnpm 12.26.0 和 Bun 1.4.5。构建与运行阶段都使用 Alpine musl，避免原生依赖的 libc 不匹配。可用 `--build-arg NPM_REGISTRY=https://registry.npmjs.org` 切换下载源。需要代理时通过 Docker 内置的 `--build-arg HTTP_PROXY`、`--build-arg HTTPS_PROXY` 和 `--build-arg NO_PROXY` 传入。

镜像将 Corepack 缓存和含开发依赖的 pnpm store 保存在 `/opt/offline/`。确认 store 非空后关闭 Corepack 网络。保留指向同一目录的 `PNPM_CONFIG_STORE_DIR` 和 `NPM_CONFIG_STORE_DIR`，Turbo 2.11.14 默认向子任务透传后者。

## Stage 2 验证与发布

[PR 验证](../../.gitea/workflows/test.yaml) 在 pull request 或手动触发时执行。[镜像发布](../../.gitea/workflows/ci.yaml) 在推送到 `main` 或手动触发时执行。手动运行发布工作流也会推送镜像。只需检查代码时运行 PR 验证。

PR 验证在 [offline-ci-verify.sh](../../scripts/offline-ci-verify.sh) 中先检查底座清单。若失败，核对仓库地址、权限与依赖哈希，缺少对应标签时执行 Stage 1。脚本使用 Runner 的 UID/GID，在 `--network=none`、`HOME=/tmp`、`CI=true` 的容器内执行与 GitHub `fast` 任务一致的检查、单测和构建。

```sh
pnpm install --offline --frozen-lockfile && pnpm check && pnpm test:unit && pnpm build
```

任一步失败即停止，PR 验证不会推送制品。镜像发布不执行离线检查与单测，先由 `prepare` 作业计算依赖哈希与提交短 SHA，校验 `shgas-iam-build`、`BUN_RUNTIME_IMAGE` 和 `ASSET_BASE_IMAGE` 清单，并输出 `build_base` 与 `git_sha`；随后 `build-iam-backend`、`build-iam-gateway`、`build-iam-sso`、`build-iam-admin` 四个并行作业在各自独立工作区检出提交，使用同一 `BUILD_BASE` 和 `--network=none` 分别构建并推送 `linux/amd64` 镜像。制品标签取检出提交 SHA 的前 12 位。确认四个同标签制品均已推送后再部署。

| 制品          | Dockerfile                                | 发布目标和参数                                               |
| ------------- | ----------------------------------------- | ------------------------------------------------------------ |
| `iam-backend` | [后端](../../apps/iam-backend/Dockerfile) | 默认 `runner`，传入 `BUN_IMAGE`                              |
| `iam-gateway` | [Gateway](../../apps/gateway/Dockerfile)  | 默认 `runner`，传入 `BUN_IMAGE`                              |
| `iam-sso`     | [SSO](../../apps/sso/Dockerfile)          | `--target asset`，传入 `ASSET_BASE_IMAGE` 和 `ASSET_VERSION` |
| `iam-admin`   | [Admin](../../apps/admin/Dockerfile)      | `--target asset`，传入 `ASSET_BASE_IMAGE` 和 `ASSET_VERSION` |

两种前端交付方式共用各自的 Dockerfile。默认 `runner` 启动 Nginx。SHRQ 选择 `asset`，将静态文件放入 `/dist/`，以制品名和提交短 SHA 设置 `ASSET_NAME` 和 `ASSET_VERSION`。由外部网关的初始化任务发布到 `/portal/` 和 `/iam-admin/` 对应目录，资产镜像本身不提供 HTTP 服务。

## 切换容器入口

后端与 Gateway 都以 `1000:1000` 在 `/opt/shgas-iam` 下运行。仅挂载所需配置、机密和种子文件，避免覆盖应用目录。更新镜像时同步替换所有旧的启动命令，包括部署覆盖文件。旧的包路径参数会被入口拒绝，回退时一并恢复对应的编排。

- 后端通过 `command: ["auth"]` 选择角色。可选 `auth`、`sso`、`integration`、`admin`、`worker`、`ops`。省略命令时显示 `ops --help`。
- Gateway 入口固定为 `gateway`，无需添加命令。设置 `IAM_GATEWAY_ENV` 为目标环境标识，须以小写字母或数字开头，其余字符可用小写字母、数字和连字符。使用只读 PG 账号，配置 APISIX Admin 地址和密钥，见[网关管理](apisix-gateway-release.md)。
- 一次性任务可用 `command: ["ops", "db", "migrate"]`，或将入口设为 `/opt/shgas-iam/ops` 后只传 `db migrate`。这个两行 POSIX 脚本用 `exec bun --no-env-file` 调用同一份 [entrypoint.mjs](../../docker/entrypoint/entrypoint.mjs)，固定选择 `ops` 并原样转发参数。它读取 `IAM_OPS_*` 配置。

### 注入连接与机密

[secrets.mjs](../../docker/entrypoint/secrets.mjs) 在进程内按角色组装配置。可直接提供角色的连接 URL 或密钥 JSON，也可用下列分字段输入。不要同时为同一目标提供两种非空输入。入口判断冲突和文件路径时将空字符串视为未提供。

- 将单字段机密挂载到 `/run/secrets/`，以 `IAM_*_FILE` 指向文件。对应的明文变量与文件互斥。入口保留 PEM 内容，其他文件最多移除末尾一个 LF 或 CRLF，保留密码中的空格。
- PostgreSQL 需要 `IAM_DB_HOST`、`IAM_DB_PORT`、`IAM_DB_NAME`、`IAM_DB_USER` 和 `IAM_DB_PASSWORD_FILE`。入口对用户名和密码编码，拒绝空白密码及 URL 不安全的库名。
- Redis 需要 `IAM_REDIS_HOST`、`IAM_REDIS_PORT`、`IAM_REDIS_DB`。按需提供 `IAM_REDIS_USERNAME` 与 `IAM_REDIS_PASSWORD_FILE`。`IAM_REDIS_TLS` 为 `true` 或 `1` 时生成 `rediss://`，为 `false`、`0` 或未设置时生成 `redis://`。Gateway 不组装 Redis。仅执行数据库迁移时可省略全部 Redis 字段。

### 轮换密钥

每个备用槽的文件和标识必须成对提供，两个槽的标识必须不同。配置在启动时加载，变更后重建对应的全部副本。

| 用途      | 现役文件和标识                                                                  | 备用文件和标识                                                          |
| --------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Auth 登录 | `IAM_LOGIN_SM2_PRIVATE_KEY_FILE`、`IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID`    | `IAM_LOGIN_SM2_PREVIOUS_PRIVATE_KEY_FILE`、`IAM_LOGIN_SM2_PREVIOUS_KID` |
| SSO 签名  | `IAM_OIDC_PRIVATE_KEY_FILE`、`IAM_SSO_API_OIDC_CURRENT_KID`                     | `IAM_OIDC_PREVIOUS_PRIVATE_KEY_FILE`、`IAM_SSO_API_OIDC_PREVIOUS_KID`   |
| Auth 短信 | `IAM_SMS_OTP_PEPPER_FILE`、`IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION`，默认 `v1` | `IAM_SMS_OTP_PREVIOUS_PEPPER_FILE`、`IAM_SMS_OTP_PREVIOUS_KEY_VERSION`  |

- SM2 私钥为 64 位十六进制字符串。Auth API 从现役私钥派生公钥，经 `GET /auth/login-credential-key` 提供给 SSO。按 [SM2 双槽轮换](authentication-and-session.md#sm2-双槽轮换) 先让全部副本接受新旧私钥，再切换现役标识。
- OIDC 使用 RSA PEM 私钥。入口生成含 `kid`、`alg: "RS256"`、`use: "sig"` 的私有 JWK。仅现役槽签名。按 [OIDC 签名密钥轮换](authentication-and-session.md#oidc-签名密钥轮换) 停流、换槽并核验 JWKS。保留旧槽直至旧令牌和退出提示都无需兼容。
- 短信 Pepper 为独立的 64 位十六进制字符串。先让所有副本加载两把密钥，再切换发码版本。最后一个旧挑战过期后才可移除旧槽，保留[短信挑战](authentication-and-session.md#短信挑战配置)的冷却和配额键。

## 运行 Ops

使用与目标服务同一提交的后端镜像。按[一次性 Ops 维护环境](deployment.md#一次性-ops-维护环境)准备参数，用 `/opt/shgas-iam/ops --help` 检查入口。

1. 启动应用前运行 `ops db migrate`。若需[迁移存量 SSO Secret](authentication-and-session.md#sso-客户端密钥切换)，给执行迁移的容器也挂载与 SSO API、Admin API 相同的 `IAM_CLIENT_SSO_SECRET_PEPPER_FILE`。使用非默认版本时同步设置 `IAM_OPS_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION`。迁移无需 Redis。若迁移失败，停止发布。
2. 空库初始化前准备 PostgreSQL、Redis、只读挂载的种子 JSON、七项 `IAM_INITIAL_*_FILE` 机密和两类文档 Worker。运行 `ops seed init --input <file>`。命令等待队列回填完成，再执行 `user-document verify-postgres` 与 `organization-document verify`。
3. 按需用 `ops client add-callback --client <code> --callback <url> --redirect <pattern>` 登记网关。下线用 `remove-callback` 传入同样的参数。回调和重定向规则各至少保留一条。命令即使未修改数据库也会驱逐 Redis 缓存，驱逐失败时修复 Redis 后用原参数重试。示例见 [Ops 手册](../../apps/iam-backend/src/surfaces/ops/README.md#custom-sso-回调)。

**仅限非生产环境重置种子。** 发布系统须禁止在生产执行 `ops seed reset --confirm --input <file>`，命令不依赖 `NODE_ENV` 判断环境。先停写、核对目标库并备份。命令先校验输入、机密及运行配置，再在一个事务内清空 `public` 表、重置序列、恢复两种组织责任和 `system_config_section` 的六项默认配置。迁移账本保留。清空事务提交后才重新初始化，重导失败不会自动恢复原数据。
