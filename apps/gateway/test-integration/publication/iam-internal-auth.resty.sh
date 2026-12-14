#!/usr/bin/env bash
set -euo pipefail

container=${1:-iam-test-infra-apisix-1}
plugin=docker/gateway/plugins/apisix/plugins/iam-internal-auth.lua
test_program=$(cat <<'LUA'
local cjson = require("cjson.safe")
package.loaded["apisix.tracer"] = {}
local request = require("apisix.core.request")
local response = require("apisix.core.response")
local upstream, sent, logged
local modules = {
  ["apisix.core"] = {
    schema = require("apisix.core.schema"),
    request = request,
    response = response,
    log = {error = function(...) logged = table.concat({...}) end},
  },
  ["resty.http"] = {
    new = function()
      return {
        set_timeout = function(_, timeout) sent = {timeout = timeout} end,
        request_uri = function(_, url, options)
          assert(not ngx.req.get_headers()["X-Client-Info"])
          sent.url, sent.options = url, options
          return upstream, "must not log test-secret"
        end,
      }
    end,
  },
}
local load_plugin = assert(loadstring(ngx.shared.iam_auth_test:get("source"), "@iam-internal-auth.lua"))
setfenv(load_plugin, setmetatable({
  require = function(name) return modules[name] or require(name) end,
  ngx = setmetatable({
    timer = {at = function(_, run, ...) run(false, ...) end},
  }, {__index = ngx}),
}, {__index = _G}))
local plugin = load_plugin()
local endpoint = "https://iam.test/internal/authz"
local defaults = {authz_endpoint = endpoint}
local client = "采购 🚚/+&="
local restricted = {authz_endpoint = endpoint, allowed_clients = {"other", client}, timeout_ms = 500,
  ssl_verify = false, strip_apikey = false}
assert(plugin.check_schema(defaults))
assert(plugin.check_schema(restricted))
assert(plugin.check_schema({authz_endpoint = "http://[::1]:3000/internal/authz", allowed_clients = {("🚚"):rep(64)}}))
for _, conf in ipairs({
  {},
  {authz_endpoint = "ftp://iam.test"},
  {authz_endpoint = "http:///internal/authz"},
  {authz_endpoint = "https://:8080/path"},
  {authz_endpoint = "http://[]/path"},
  {authz_endpoint = "https://name:password@iam.test"},
  {authz_endpoint = endpoint .. "#fragment"},
  {authz_endpoint = endpoint .. "\1"},
  {authz_endpoint = endpoint .. " path"},
  {authz_endpoint = endpoint, unexpected = true},
  {authz_endpoint = endpoint, allowed_clients = {}},
  {authz_endpoint = endpoint, allowed_clients = {""}},
  {authz_endpoint = endpoint, allowed_clients = {"a", "a"}},
  {authz_endpoint = endpoint, allowed_clients = {("界"):rep(65)}},
  {authz_endpoint = endpoint, timeout_ms = 499},
  {authz_endpoint = endpoint, timeout_ms = 15001},
  {authz_endpoint = endpoint, strip_apikey = "false"},
  {authz_endpoint = endpoint, ssl_verify = 0},
}) do
  local ok, err = plugin.check_schema(conf)
  assert(not ok and type(err) == "string", cjson.encode(conf))
end

local raw = ngx.encode_base64(assert(cjson.encode({version = 1, clientCode = client, clientName = "采购部"})))
local success = {status = 200, headers = {["x-CLIent-info"] = raw}}
local function access(conf, key, res)
  upstream, sent, logged = res, nil, nil
  ngx.req.set_header("apikey", key)
  ngx.req.set_header("X-Client-Info", "forged")
  for _, name in ipairs({"Content-Type", "Retry-After", "Cache-Control", "Pragma"}) do
    response.set_header(name, nil)
  end
  local status, body = plugin.access(conf, {var = {request_id = "request-1", request_uri = "/resource?id=1"}})
  local headers = ngx.req.get_headers()
  if status then
    assert(not headers["X-Client-Info"])
    assert(ngx.header["Cache-Control"] == "no-store" and ngx.header.Pragma == "no-cache")
    if type(body) == "table" then assert(ngx.header["Content-Type"] == "application/json") end
  else
    assert(headers["X-Client-Info"] == raw)
    assert(headers.apikey == (conf.strip_apikey == false and key or nil))
  end
  return status, body
end

for _, key in ipairs({false, "", {"test-secret", "second"}}) do
  local status, body = access(defaults, key or nil, success)
  assert(status == 401 and body.code == "AUTH.UNAUTHORIZED" and body.message == "非法访问" and not sent)
end
assert(access(defaults, "test-secret", success) == nil)
assert(sent.url == endpoint and sent.timeout == 3000 and sent.options.method == "GET" and sent.options.ssl_verify)
local headers = sent.options.headers
assert(headers.apikey == "test-secret" and not headers["X-Client-Info"])
for _, name in ipairs({"IP-Chain", "X-Real-IP", "X-Forwarded-For"}) do
  assert(headers[name] == ngx.var.remote_addr)
end
assert(headers["X-Forwarded-Uri"] == "/resource?id=1" and headers["X-Forwarded-Method"] == "POST")
assert(headers["X-Request-Id"] == "request-1" and headers.traceparent == "test-trace")
assert(access(restricted, "test-secret", success) == nil)
assert(sent.timeout == 500 and sent.options.ssl_verify == false)
local status, body = access({authz_endpoint = endpoint, allowed_clients = {client .. "x"}}, "test-secret", success)
assert(status == 403 and body.code == "COMMON.FORBIDDEN" and body.message == "当前应用无权访问该接口")

status, body = access(defaults, "test-secret")
assert(status == 503 and body.code == "COMMON.SERVICE_UNAVAILABLE" and body.message == "内部鉴权服务暂不可用")
assert(logged == "iam-internal-auth authz endpoint request failed")
status, body = access(defaults, "test-secret", {status = 429, headers = {
  ["retry-after"] = "7", ["content-type"] = "text/plain", ["X-Client-Info"] = raw,
}, body = "retry"})
assert(status == 429 and body == "retry" and ngx.header["Retry-After"] == "7")
assert(ngx.header["Content-Type"] == "text/plain" and not ngx.header["X-Client-Info"])
status, body = access(defaults, "test-secret", {status = 401, headers = {}, body = "{}"})
assert(status == 401 and body == "{}" and ngx.header["Content-Type"] == "application/json")
for _, value in ipairs({
  false, "", {raw, raw}, "!", raw .. "!", ngx.encode_base64("bad JSON"), ngx.encode_base64("null"),
  ngx.encode_base64('{"version":2,"clientCode":"a","clientName":"b"}'),
  ngx.encode_base64('{"version":1,"clientCode":"","clientName":"b"}'),
  ngx.encode_base64('{"version":1,"clientCode":1,"clientName":"b"}'),
  ngx.encode_base64('{"version":1,"clientCode":"a"}'),
  ngx.encode_base64('{"version":1,"clientCode":"a","clientName":"\255"}'),
  ngx.encode_base64('{"version":1,"clientCode":"a","clientName":"b","clientSecret":"secret"}'),
}) do
  status, body = access(defaults, "test-secret", {status = 200, headers = {["X-Client-Info"] = value or nil}})
  assert(status == 502 and body.code == "COMMON.BAD_GATEWAY" and body.message == "内部鉴权响应异常")
  assert(logged == "iam-internal-auth invalid X-Client-Info response")
end
response.set_header("X-IAM-Auth-Test", "passed")
LUA
)

runner='
  test_dir=$(mktemp -d)
  trap '\''rm -f "$test_dir/test.sock"; rmdir "$test_dir"'\'' EXIT
  resty --errlog-level error --shdict "iam_auth_test 1m" -I /usr/local/apisix -I /usr/local/apisix/deps/share/lua/5.1 -I /usr/local/apisix/deps/lib/lua/5.1 \
    --http-conf "server {
      listen unix:$test_dir/test.sock;
      location / { content_by_lua_block {
        $1
      } }
    }" \
    -e "
      assert(ngx.shared.iam_auth_test:set(\"source\", io.read(\"*a\")))
      local sock = ngx.socket.tcp()
      assert(sock:connect(\"unix:$test_dir/test.sock\"))
      assert(sock:send(\"POST / HTTP/1.0\\r\\nHost: localhost\\r\\ntraceparent: test-trace\\r\\n\\r\\n\"))
      local response = assert(sock:receive(\"*a\"))
      assert(response:find(\"X-IAM-Auth-Test: passed\", 1, true), response)
      print(\"Internal auth schema, credentials, identity and failures verified in OpenResty\")
    "
'

if command -v resty >/dev/null 2>&1 && [[ -d /usr/local/apisix ]]; then
  sh -c "$runner" sh "$test_program" < "$plugin"
else
  docker exec -i "$container" sh -c "$runner" sh "$test_program" < "$plugin"
fi
