#!/usr/bin/env bash
set -euo pipefail

# Run from the repository root. This starts an isolated Resty process in the named container.
container=${1:-iam-test-infra-apisix-1}
plugin=docker/gateway/plugins/apisix/plugins/iam-sso-callback.lua
test_program=$(cat <<'LUA'
local cjson = require("cjson.safe")
local schema = require("apisix.core.schema")
package.loaded["apisix.tracer"] = {}
local set_header = require("apisix.core.response").set_header
local request, upstream, sent, status, body, logged
local gateway_ngx = setmetatable({
  var = {},
  req = {
    get_method = function() return request.method end,
    get_uri_args = function() return request.args, request.args_error end,
    get_headers = function() return {} end,
  },
  exit = function() end,
  timer = {at = function(delay, run)
    assert(delay == 0)
    run(false)
  end},
}, {__index = ngx})
gateway_ngx.send_headers = function() status = gateway_ngx.status end

local modules = {
  ["apisix.core"] = {
    schema = schema,
    response = {
      set_header = set_header,
      exit = function(code, json) status, body = code, json end,
    },
    log = {error = function(message) logged = message end},
  },
  ["resty.http"] = {
    new = function()
      return {
        set_timeout = function(_, timeout) sent = {timeout = timeout} end,
        request_uri = function(_, url, options)
          sent.url, sent.options = url, options
          return upstream
        end,
      }
    end,
  },
}
local load_plugin = assert(loadstring(ngx.shared.iam_sso_test:get("source"), "@iam-sso-callback.lua"))
setfenv(load_plugin, setmetatable({
  ngx = gateway_ngx,
  require = function(name) return modules[name] or require(name) end,
}, {__index = _G}))
local plugin = load_plugin()

local function extend(base, fields)
  local result = {}
  for k, v in pairs(base) do result[k] = v end
  for k, v in pairs(fields) do result[k] = v end
  return result
end

local client = "legacy:client"
local prefix = "local_legacy%3Aclient"
local callback = {client_code = client, client_secret = "secret", token_endpoint = "https://iam.test/sso/token"}
local login = {
  mode = "login",
  client_code = client,
  authorize_endpoint = "https://iam.test/sso/authorize?custom=1",
  callback_endpoint = "https://app.test/sso/callback",
  pkce_enabled = true,
  pkce_cookie_path = "/sso/callback",
  pkce_ttl_seconds = 120,
}
local refresh = {
  mode = "refresh",
  client_code = client,
  client_secret = "secret",
  token_refresh_endpoint = "https://iam.test/sso/token/refresh",
  refresh_cookie_path = "/sso/refresh",
}
local pkce_callback = extend(callback, {
  mode = "callback",
  pkce_enabled = true,
  pkce_cookie_path = login.pkce_cookie_path,
  refresh_token_cookie = true,
  refresh_cookie_path = refresh.refresh_cookie_path,
})
for _, conf in ipairs({callback, login, pkce_callback, refresh}) do
  assert(plugin.check_schema(conf))
end
for _, conf in ipairs({
  {client_code = client, client_secret = "secret"},
  extend(callback, {authorize_endpoint = login.authorize_endpoint}),
  extend(callback, {timeout_ms = 499}),
  extend(callback, {refresh_token_cookie = true}),
  extend(callback, {refresh_token_cookie = true, refresh_cookie_path = "/"}),
  extend(callback, {refresh_token_cookie = true, refresh_cookie_path = "//"}),
  extend(login, {client_secret = "secret"}),
  extend(login, {refresh_token_cookie = true}),
  extend(login, {refresh_cookie_path = "/sso/refresh"}),
  extend(login, {unexpected = true}),
  {mode = "login", client_code = client},
  {mode = "refresh", client_code = client, client_secret = "secret"},
  {mode = "refresh", client_code = client, client_secret = "secret", token_refresh_endpoint = refresh.token_refresh_endpoint},
  extend(refresh, {refresh_cookie_path = "/"}),
  extend(refresh, {mode = "rotate"}),
  extend(refresh, {pkce_enabled = true}),
  extend(refresh, {append_token_query = true}),
  extend(refresh, {refresh_cookie_path = "/sso/refresh;Secure"}),
}) do
  local accepted, error_message = plugin.check_schema(conf)
  assert(not accepted and type(error_message) == "string", cjson.encode(conf))
end

local headers = {"Set-Cookie", "Location", "Content-Length", "Content-Type", "Retry-After", "Allow"}
local function access(conf, req, response)
  for _, name in ipairs(headers) do set_header(name, nil) end
  request, upstream, sent, status, body, logged = req, response, nil, nil, nil, nil
  gateway_ngx.var = extend({
    scheme = "https",
    http_host = "app.test",
    remote_addr = "192.0.2.10",
    http_traceparent = "test-trace",
  }, req.var or {})
  plugin.access(conf, {var = {request_id = "test-request"}})
  assert(ngx.header["Cache-Control"] == "no-store")
  assert(ngx.header["Pragma"] == "no-cache")
  assert(ngx.header["Referrer-Policy"] == "no-referrer")
end

local function ok(data)
  return {status = 200, headers = {}, body = assert(cjson.encode({code = 200, data = data}))}
end

local function err(code, retry_after)
  return {status = code, headers = {["Retry-After"] = retry_after}, body = '{"code":"SSO.TEST","message":"test"}'}
end

local function assert_cookie(actual, name, value, path, max_age)
  assert(actual == prefix .. "_" .. name .. "=" .. value
    .. "; Path=" .. path .. "; HttpOnly; SameSite=Lax; Max-Age=" .. max_age .. "; Secure", tostring(actual))
end

access(login, {method = "POST"})
assert(status == 405 and ngx.header.Allow == "GET")
for _, args in ipairs({
  {},
  {redirectUrl = "https://other.test/"},
  {redirectUrl = "https://app.test/", state = "\r\n"},
  {redirectUrl = "https://app.test/", prompt = "consent"},
  {redirectUrl = "https://app.test/", max_age = "01"},
}) do
  access(login, {method = "GET", args = args})
  assert(status == 400 and body.code == "COMMON.BAD_REQUEST" and not ngx.header["Set-Cookie"])
end

local landing = "https://app.test/page?keep=1&state=old#section"
local login_req = {method = "GET", args = {redirectUrl = landing, prompt = "login", state = "s +", max_age = "0"}}
access(extend(login, {pkce_enabled = false}), login_req)
assert(status == 302 and not ngx.header["Set-Cookie"] and not ngx.header.Location:find("code_challenge", 1, true))
access(login, login_req)
local function sha256_b64url(value)
  local digest = assert(require("resty.sha256"):new())
  assert(digest:update(value))
  return (ngx.encode_base64(assert(digest:final()), true):gsub("%+", "-"):gsub("/", "_"))
end

local function parse_set_cookie(header)
  local name, value = header:match("^([^=]+)=([^;]*);")
  assert(name and value, tostring(header))
  return name, value
end

assert(status == 302 and tonumber(ngx.header["Content-Length"]) == 0 and not sent)
local pkce_cookie_name, pkce_cookie_value = parse_set_cookie(ngx.header["Set-Cookie"])
local preserve_flag, verifier = assert(pkce_cookie_value:match("^([01])%.(.+)$"))
assert(preserve_flag == "1" and #verifier == 43 and verifier:match("^[a-zA-Z0-9_-]+$"))
local expected_tx = sha256_b64url("pkce:s +"):sub(1, 22)
assert(pkce_cookie_name == prefix .. "_pkce_" .. expected_tx)
assert_cookie(ngx.header["Set-Cookie"], "pkce_" .. expected_tx, pkce_cookie_value, "/sso/callback", 120)
local location = ngx.header.Location
assert(location:find("https://iam.test/sso/authorize?custom=1&", 1, true) == 1)
local args = ngx.decode_args(location:match("%?(.*)$"))
assert(args.client == client and args.redirectUrl == landing and args.callbackUrl == login.callback_endpoint)
assert(args.state == "s +" and args.prompt == "login" and args.max_age == "0")
assert(args.code_challenge_method == "S256")
assert(args.code_challenge == sha256_b64url(verifier))
access(login, login_req)
assert(status == 302 and ngx.header["Set-Cookie"]:match("=([^;]+);") ~= pkce_cookie_value)

local callback_req = {method = "GET", args = {code = "a+b", redirectUrl = landing}}
local tokens = {sid = "session", ttl = 101.9, state = "issued state", refreshToken = "refresh+token", refreshTtl = 202.9}
access(callback, callback_req, ok({sid = tokens.sid, ttl = tokens.ttl, state = tokens.state}))
assert(status == 302 and ngx.header.Location == "https://app.test/page?keep=1&state=issued%20state#section")
assert_cookie(ngx.header["Set-Cookie"], "session", "session", "/", 101)
assert(not sent.options.body:find("code_verifier", 1, true))
access(callback, callback_req, ok(tokens))
assert(status == 302 and type(ngx.header["Set-Cookie"]) == "string")
assert_cookie(ngx.header["Set-Cookie"], "session", "session", "/", 101)

access(pkce_callback, callback_req)
assert(status == 400 and body.message == "Invalid PKCE verifier" and not sent and not ngx.header["Set-Cookie"])
local pkce_callback_req = {
  method = "GET",
  args = {code = "a+b", redirectUrl = landing, state = "s +"},
  var = {http_cookie = "other=a; " .. pkce_cookie_name .. "=invalid"},
}
access(pkce_callback, pkce_callback_req)
assert(status == 400 and body.message == "Invalid PKCE verifier" and not sent)
assert_cookie(ngx.header["Set-Cookie"], "pkce_" .. expected_tx, "", "/sso/callback", 0)

pkce_callback_req.var.http_cookie = "other=a; " .. pkce_cookie_name .. "=" .. pkce_cookie_value
access(pkce_callback, pkce_callback_req, ok(extend(tokens, {state = "s +"})))
assert(status == 302 and sent.url == callback.token_endpoint)
assert(ngx.header.Location == "https://app.test/page?keep=1&state=s%20%2B#section")
assert(sent.options.body == "code=a%2Bb&redirect_uri=https%3A%2F%2Fapp.test%2Fpage%3Fkeep%3D1%26state%3Dold%23section"
  .. "&code_verifier=" .. verifier)
local cookies = ngx.header["Set-Cookie"]
assert(type(cookies) == "table" and #cookies == 3)
assert_cookie(cookies[1], "session", "session", "/", 101)
assert_cookie(cookies[2], "refresh", "refresh+token", "/sso/refresh", 202)
assert_cookie(cookies[3], "pkce_" .. expected_tx, "", "/sso/callback", 0)

access(pkce_callback, pkce_callback_req, err(400))
assert(status == 400 and body.code == "SSO.TEST")
assert_cookie(ngx.header["Set-Cookie"], "pkce_" .. expected_tx, "", "/sso/callback", 0)
access(pkce_callback, pkce_callback_req, err(429, "7"))
assert(status == 429 and body.code == "SSO.TEST" and ngx.header["Retry-After"] == "7" and not ngx.header["Set-Cookie"])
access(pkce_callback, pkce_callback_req, err(503, "7"))
assert(status == 503 and not ngx.header["Set-Cookie"])
access(pkce_callback, pkce_callback_req, ok(extend(tokens, {refreshToken = "invalid;token"})))
assert(status == 502 and body.code == "COMMON.BAD_GATEWAY" and not ngx.header["Set-Cookie"])

access(login, {method = "GET", args = {redirectUrl = landing}})
assert(status == 302)
local tab1_cookie_name, tab1_cookie_val = parse_set_cookie(ngx.header["Set-Cookie"])
local tab1_state = assert(ngx.decode_args(ngx.header.Location:match("%?(.*)$")).state)
local tab1_verifier = assert(tab1_cookie_val:match("^0%.(.+)$"))
access(login, {method = "GET", args = {redirectUrl = landing}})
assert(status == 302)
local tab2_cookie_name, tab2_cookie_val = parse_set_cookie(ngx.header["Set-Cookie"])
local tab2_state = assert(ngx.decode_args(ngx.header.Location:match("%?(.*)$")).state)
local tab2_verifier = assert(tab2_cookie_val:match("^0%.(.+)$"))
assert(tab1_cookie_name ~= tab2_cookie_name and tab1_state ~= tab2_state and tab1_verifier ~= tab2_verifier)
local both_cookies = tab1_cookie_name .. "=" .. tab1_cookie_val .. "; " .. tab2_cookie_name .. "=" .. tab2_cookie_val
access(pkce_callback, {method = "GET", args = {code = "c2", redirectUrl = landing, state = tab2_state}, var = {http_cookie = both_cookies}}, ok(extend(tokens, {state = tab2_state})))
assert(status == 302 and ngx.header.Location == "https://app.test/page?keep=1#section")
assert(sent.options.body:find("&code_verifier=" .. tab2_verifier, 1, true))
assert(ngx.header["Set-Cookie"][3]:find(tab2_cookie_name .. "=;", 1, true) == 1)
access(pkce_callback, {method = "GET", args = {code = "c1", redirectUrl = landing, state = tab1_state}, var = {http_cookie = both_cookies}}, ok(extend(tokens, {state = tab1_state})))
assert(status == 302 and ngx.header.Location == "https://app.test/page?keep=1#section")
assert(sent.options.body:find("&code_verifier=" .. tab1_verifier, 1, true))
assert(ngx.header["Set-Cookie"][3]:find(tab1_cookie_name .. "=;", 1, true) == 1)

access(login, {method = "GET", args = {redirectUrl = landing, state = "pkce:tab-a"}})
local taba_name, taba_val = parse_set_cookie(ngx.header["Set-Cookie"])
access(login, {method = "GET", args = {redirectUrl = landing, state = "0.tab-b"}})
local tabb_name, tabb_val = parse_set_cookie(ngx.header["Set-Cookie"])
local tabb_verifier = assert(tabb_val:match("^1%.(.+)$"))
assert(taba_name ~= tabb_name)
local ab_cookies = taba_name .. "=" .. taba_val .. "; " .. tabb_name .. "=" .. tabb_val
access(pkce_callback, {method = "GET", args = {code = "ca", redirectUrl = landing, state = "pkce:tab-a"}, var = {http_cookie = ab_cookies}}, err(400))
assert(status == 400 and ngx.header["Set-Cookie"]:find(taba_name .. "=;", 1, true) == 1)
access(pkce_callback, {method = "GET", args = {code = "cb", redirectUrl = landing, state = "0.tab-b"}, var = {http_cookie = tabb_name .. "=" .. tabb_val}}, ok(extend(tokens, {state = "0.tab-b"})))
assert(status == 302 and ngx.header.Location == "https://app.test/page?keep=1&state=0.tab-b#section")
assert(sent.options.body:find("&code_verifier=" .. tabb_verifier, 1, true))

local refresh_req = {
  method = "POST",
  var = {http_cookie = "other=a; " .. prefix .. "_refresh=old+token", http_origin = "https://app.test"},
}
access(refresh, {method = "GET"})
assert(status == 405 and ngx.header.Allow == "POST")
access(refresh, {method = "POST", var = {http_sec_fetch_site = "cross-site", http_origin = "https://app.test"}})
assert(status == 403 and body.code == "COMMON.FORBIDDEN" and not sent)
access(refresh, {method = "POST", var = {http_origin = "https://other.test"}})
assert(status == 403 and body.code == "COMMON.FORBIDDEN" and not sent)
access(refresh, {method = "POST", var = {http_origin = "null"}})
assert(status == 403 and body.code == "COMMON.FORBIDDEN" and not sent)
access(refresh, {method = "POST", var = {http_origin = ""}})
assert(status == 403 and body.code == "COMMON.FORBIDDEN" and not sent)
access(refresh, {method = "POST", var = {http_cookie = prefix .. '_refresh="invalid"'}})
assert(status == 401 and body.code == "AUTH.UNAUTHORIZED" and not sent and not ngx.header["Set-Cookie"])

access(refresh, refresh_req, ok(tokens))
assert(status == 200 and ngx.header["Content-Type"] == "application/json")
assert(body.data.ttl == tokens.ttl and body.data.refreshTtl == tokens.refreshTtl)
assert(not body.data.sid and not body.data.refreshToken)
assert(sent.url == refresh.token_refresh_endpoint and sent.options.method == "POST" and sent.timeout == 5000)
assert(sent.options.body == "refresh_token=old%2Btoken" and sent.options.ssl_verify)
local forwarded = sent.options.headers
assert(forwarded.Authorization == "Basic " .. ngx.encode_base64("legacy%3Aclient:secret"))
assert(forwarded["Content-Type"] == "application/x-www-form-urlencoded")
assert(forwarded["X-Real-IP"] == "192.0.2.10" and forwarded["X-Forwarded-For"] == "192.0.2.10")
assert(forwarded["X-Request-Id"] == "test-request" and forwarded.traceparent == "test-trace")
cookies = ngx.header["Set-Cookie"]
assert(type(cookies) == "table" and #cookies == 2)
assert_cookie(cookies[1], "session", "session", "/", 101)
assert_cookie(cookies[2], "refresh", "refresh+token", "/sso/refresh", 202)

local allowed_refresh = extend(refresh, {allowed_redirect_origins = {"https://other.app.test:443"}})
access(allowed_refresh, {method = "POST", var = extend(refresh_req.var, {http_origin = "https://other.app.test"})}, ok(tokens))
assert(status == 200)
access(refresh, refresh_req, err(401))
assert(status == 401 and body.code == "SSO.TEST")
cookies = ngx.header["Set-Cookie"]
assert(type(cookies) == "table" and #cookies == 2)
assert_cookie(cookies[1], "session", "", "/", 0)
assert_cookie(cookies[2], "refresh", "", "/sso/refresh", 0)
for _, transient in ipairs({429, 503}) do
  access(refresh, refresh_req, err(transient, "9"))
  assert(status == transient and ngx.header["Retry-After"] == "9" and not ngx.header["Set-Cookie"])
end
access(refresh, refresh_req)
assert(status == 502 and not ngx.header["Set-Cookie"] and logged == "iam-sso-callback token endpoint request failed")
access(refresh, refresh_req, ok(extend(tokens, {refreshTtl = 0})))
assert(status == 502 and not ngx.header["Set-Cookie"])
set_header("X-IAM-SSO-Test", "passed")
LUA
)

runner='
  test_dir=$(mktemp -d)
  trap '\''rm -f "$test_dir/test.sock"; rmdir "$test_dir"'\'' EXIT
  resty --shdict "iam_sso_test 1m" -I /usr/local/apisix -I /usr/local/apisix/deps/share/lua/5.1 \
    --http-conf "server {
      listen unix:$test_dir/test.sock;
      location / { content_by_lua_block {
        $1
      } }
    }" \
    -e "
      assert(ngx.shared.iam_sso_test:set(\"source\", io.read(\"*a\")))
      local sock = ngx.socket.tcp()
      assert(sock:connect(\"unix:$test_dir/test.sock\"))
      assert(sock:send(\"GET / HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n\"))
      local response = assert(sock:receive(\"*a\"))
      assert(response:find(\"X-IAM-SSO-Test: passed\", 1, true), response)
      print(\"Custom SSO schema, login, callback, refresh and Set-Cookie verified in OpenResty\")
    "
'

if command -v resty >/dev/null 2>&1 && [[ -d /usr/local/apisix ]]; then
  sh -c "$runner" sh "$test_program" < "$plugin"
else
  docker exec -i "$container" sh -c "$runner" sh "$test_program" < "$plugin"
fi
