ARG APISIX_IMAGE=docker.xuanyuan.run/apache/apisix:3.16.0-debian
FROM ${APISIX_IMAGE}
COPY e2e/system/docker/apisix/apisix.yaml /usr/local/apisix/conf/config.yaml
COPY docker/gateway/plugins/apisix/plugins/iam-sso-callback.lua /usr/local/apisix/custom-plugins/apisix/plugins/iam-sso-callback.lua
COPY docker/gateway/plugins/apisix/plugins/iam-internal-auth.lua /usr/local/apisix/custom-plugins/apisix/plugins/iam-internal-auth.lua
