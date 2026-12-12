local core = require("apisix.core")
local http = require("resty.http")
local cjson = require("cjson.safe")
local random = require("resty.random")
local sha256 = require("resty.sha256")
local ngx = ngx

local schema = {
  type = "object",
  properties = {
    mode = {type = "string", enum = {"callback", "login", "refresh"}, default = "callback"},
    client_code = {type = "string", minLength = 1, maxLength = 64},
    client_secret = {type = "string", minLength = 1, maxLength = 255},
    token_endpoint = {type = "string", pattern = [[^https?://\S+$]]},
    token_refresh_endpoint = {type = "string", pattern = [[^https?://\S+$]]},
    authorize_endpoint = {type = "string", pattern = [[^https?://\S+$]]},
    callback_endpoint = {type = "string", pattern = [[^https?://\S+$]]},
    allowed_redirect_origins = {
      type = "array",
      minItems = 1,
      uniqueItems = true,
      items = {type = "string", pattern = [[^https?://[^/?#\s]+$]]},
    },
    cookie_secure = {anyOf = {{enum = {"auto"}}, {type = "boolean"}}, default = "auto"},
    append_token_query = {type = "boolean", default = false},
    pkce_enabled = {type = "boolean", default = false},
    pkce_cookie_path = {type = "string", pattern = [[^/\S*$]], default = "/"},
    pkce_ttl_seconds = {type = "integer", minimum = 60, maximum = 1800, default = 600},
    refresh_token_cookie = {type = "boolean", default = false},
    refresh_cookie_path = {type = "string", pattern = [[^/\S*$]]},
    timeout_ms = {type = "integer", minimum = 500, maximum = 15000, default = 5000},
    ssl_verify = {type = "boolean", default = true},
  },
  required = {"client_code"},
  additionalProperties = false,
}

local _M = {
  version = 0.1,
  priority = 999, -- After limit-req (1001) in access. jwt-auth already owns 2510.
  name = "iam-sso-callback",
  schema = schema,
}

local bad_gateway = {
  code = "COMMON.BAD_GATEWAY",
  message = "登录回调服务暂不可用，请返回应用重新登录",
}

local function rfc3986_encode(value)
  return (value:gsub("[^a-zA-Z0-9._~%-]", function(byte)
    return string.format("%%%02X", byte:byte())
  end))
end

local function origin(scheme, authority)
  if not scheme or not authority or authority == "" or authority:find("[@%s%c\\]") then
    return nil
  end

  scheme = scheme:lower()
  local default_port
  if scheme == "http" then
    default_port = ":80"
  elseif scheme == "https" then
    default_port = ":443"
  else
    return nil
  end

  local host = authority:lower():gsub(default_port .. "$", "")
  if host ~= "" then
    return scheme .. "://" .. host
  end
end

local function url_origin(url)
  return origin(url:match("^(%a+)://([^/?#]+)"))
end

local function redirect_allowed(conf, redirect_url)
  local redirect_origin = url_origin(redirect_url)
  if not redirect_origin then
    return false
  end
  if not conf.allowed_redirect_origins then
    return redirect_origin == origin(ngx.var.scheme, ngx.var.http_host)
  end
  for _, allowed in ipairs(conf.allowed_redirect_origins) do
    if redirect_origin == url_origin(allowed) then
      return true
    end
  end
  return false
end

local function redirect_location(redirect_url, sid, state, append_token_query)
  local base, fragment = redirect_url:match("^([^#]*)(.*)$")
  local path, query = base:match("^([^?]*)%??(.*)$")
  local params = {}
  for pair in query:gmatch("[^&]+") do
    local key = ngx.unescape_uri(pair:match("^[^=]*"))
    if key ~= "state" and (key ~= "token" or not append_token_query) then
      params[#params + 1] = pair
    end
  end
  if append_token_query then
    params[#params + 1] = "token=" .. rfc3986_encode(sid)
  end
  if state ~= nil then
    params[#params + 1] = "state=" .. rfc3986_encode(state)
  end
  if #params == 0 then
    return path .. fragment
  end
  return path .. "?" .. table.concat(params, "&") .. fragment
end

local function json_response(status, body)
  core.response.set_header("Content-Type", "application/json")
  return core.response.exit(status, body)
end

local function bad_request(message, expired_pkce)
  if expired_pkce then
    core.response.set_header("Set-Cookie", expired_pkce)
  end
  return json_response(400, {code = "COMMON.BAD_REQUEST", message = message})
end

local function query_string(value)
  return type(value) == "string" and not value:find("[\r\n]")
end

local function valid_redirect(conf, url)
  return query_string(url) and url ~= "" and redirect_allowed(conf, url)
end

local function read_cookie(cookie_header, name)
  for pair in (cookie_header or ""):gmatch("[^;]+") do
    local key, value = pair:match("^%s*([^%s=]+)%s*=(.-)%s*$")
    if key == name then
      return value
    end
  end
end

local function valid_cookie_value(value)
  return type(value) == "string" and value ~= "" and not value:find('[%c%s",;\\]')
end

local function valid_ttl(ttl)
  return type(ttl) == "number" and ttl > 0 and ttl < math.huge
end

local function cookie_name(client_code, kind, suffix)
  return "local_" .. client_code .. "_" .. kind .. (suffix and ("_" .. suffix) or "")
end

local function cookie(conf, client_code, kind, value, ttl, suffix)
  local secure = conf.cookie_secure
  if secure == nil or secure == "auto" then
    secure = ngx.var.scheme == "https" or ngx.var.http_x_forwarded_proto == "https"
  end
  local path = conf[kind .. "_cookie_path"] or "/"
  return cookie_name(client_code, kind, suffix) .. "=" .. value
    .. "; Path=" .. path .. "; HttpOnly; SameSite=Lax; Max-Age=" .. math.floor(ttl)
    .. (secure and "; Secure" or "")
end

local function redirect(location)
  core.response.set_header("Location", location, "Content-Length", "0")
  ngx.status = ngx.HTTP_MOVED_TEMPORARILY
  ngx.send_headers()
  return ngx.exit(ngx.HTTP_OK)
end

local function log_exchange_failure(premature)
  if not premature then
    core.log.error("iam-sso-callback token endpoint request failed")
  end
end

local function post_token(conf, ctx, client_code, endpoint, form)
  local httpc = http.new()
  local response
  if httpc then
    httpc:set_timeout(conf.timeout_ms or 5000)
    response = httpc:request_uri(endpoint, {
      method = "POST",
      headers = {
        ["Content-Type"] = "application/x-www-form-urlencoded",
        ["Authorization"] = "Basic " .. ngx.encode_base64(client_code .. ":" .. conf.client_secret),
        ["X-Request-Id"] = ngx.var.http_x_request_id or ctx.var.request_id
          or ngx.req.get_headers()["X-Request-Id"],
        ["traceparent"] = ngx.var.http_traceparent,
        ["X-Real-IP"] = ngx.var.remote_addr,
        ["X-Forwarded-For"] = ngx.var.remote_addr,
      },
      body = form,
      ssl_verify = conf.ssl_verify ~= false,
    })
  end
  if not response then
    -- Nginx appends the raw request line to logs emitted in the request context.
    ngx.timer.at(0, log_exchange_failure)
  end
  return response
end

local function upstream_error(response)
  local retry_after = response.headers["Retry-After"]
  if type(retry_after) == "string" then
    core.response.set_header("Retry-After", retry_after)
  end
  local status = response.status >= 400 and response.status < 600 and response.status or 502
  local body = cjson.decode(response.body)
  if type(body) == "table" and (type(body.code) == "string" or type(body.code) == "number")
    and type(body.message) == "string" then
    return json_response(status, {code = body.code, message = body.message})
  end
  return json_response(status, bad_gateway)
end

local function token_data(response)
  local body = cjson.decode(response.body)
  local data = type(body) == "table" and body.code == 200 and body.data
  if type(data) == "table" and valid_cookie_value(data.sid) and valid_ttl(data.ttl) then
    return data
  end
end

local function base64url(raw)
  return (ngx.encode_base64(raw, true):gsub("%+", "-"):gsub("/", "_"))
end

local function sha256_base64url(value)
  local digest = sha256:new()
  local hash = digest and digest:update(value) and digest:final()
  if hash then
    return base64url(hash)
  end
end

local function pkce_tx(state)
  local hash = sha256_base64url("pkce:" .. state)
  if hash then
    return hash:sub(1, 22)
  end
end

local function append_query(endpoint, params)
  local base, fragment = endpoint:match("^([^#]*)(.*)$")
  local separator = "?"
  if base:find("?", 1, true) then
    local last = base:sub(-1)
    separator = (last == "?" or last == "&") and "" or "&"
  end
  local query = {}
  for key, value in pairs(params) do
    query[#query + 1] = key .. "=" .. rfc3986_encode(value)
  end
  return base .. separator .. table.concat(query, "&") .. fragment
end

local function login(conf, _, client_code)
  local args, args_err = ngx.req.get_uri_args()
  if args_err then
    return bad_request("Invalid query parameters")
  end
  if not valid_redirect(conf, args.redirectUrl) then
    return bad_request("Invalid redirectUrl")
  end
  if args.state ~= nil and not query_string(args.state) then
    return bad_request("Invalid state")
  end
  if args.prompt ~= nil and args.prompt ~= "none" and args.prompt ~= "login" then
    return bad_request("Invalid prompt")
  end
  if args.max_age ~= nil and (not query_string(args.max_age)
    or (args.max_age ~= "0" and not args.max_age:match("^[1-9][0-9]*$"))) then
    return bad_request("Invalid max_age")
  end

  local params = {
    client = conf.client_code,
    redirectUrl = args.redirectUrl,
    callbackUrl = conf.callback_endpoint,
    state = args.state,
    prompt = args.prompt,
    max_age = args.max_age,
  }
  if conf.pkce_enabled then
    local raw = random.bytes(32, true)
    local verifier = raw and base64url(raw)
    local challenge = verifier and sha256_base64url(verifier)
    if not challenge then
      return json_response(502, bad_gateway)
    end
    local preserve_state = "1"
    local state_param = args.state
    if state_param == nil then
      local nonce = random.bytes(16, true)
      if not nonce then
        return json_response(502, bad_gateway)
      end
      state_param = base64url(nonce)
      preserve_state = "0"
    end
    local tx = pkce_tx(state_param)
    if not tx then
      return json_response(502, bad_gateway)
    end
    params.state = state_param
    params.code_challenge = challenge
    params.code_challenge_method = "S256"
    core.response.set_header(
      "Set-Cookie",
      cookie(conf, client_code, "pkce", preserve_state .. "." .. verifier, conf.pkce_ttl_seconds or 600, tx)
    )
  end
  return redirect(append_query(conf.authorize_endpoint, params))
end

local function callback(conf, ctx, client_code)
  local args, args_err = ngx.req.get_uri_args()
  if args_err then
    return bad_request("Invalid query parameters")
  end
  local tx = conf.pkce_enabled and query_string(args.state) and pkce_tx(args.state) or nil
  local expired_pkce = tx and cookie(conf, client_code, "pkce", "", 0, tx) or nil
  local code, redirect_url = args.code, args.redirectUrl
  if not query_string(code) or code == "" then
    return bad_request("Invalid code", expired_pkce)
  end
  if not valid_redirect(conf, redirect_url) then
    return bad_request("Invalid redirectUrl", expired_pkce)
  end
  if args.client ~= nil and args.client ~= conf.client_code then
    return bad_request("Invalid client", expired_pkce)
  end
  if args.state ~= nil and not query_string(args.state) then
    return bad_request("Invalid state", expired_pkce)
  end

  local form = "code=" .. rfc3986_encode(code) .. "&redirect_uri=" .. rfc3986_encode(redirect_url)
  local preserve_state
  if conf.pkce_enabled then
    local raw_pkce = tx and read_cookie(ngx.var.http_cookie, cookie_name(client_code, "pkce", tx))
    local verifier
    if raw_pkce then
      preserve_state, verifier = raw_pkce:match("^([01])%.([a-zA-Z0-9._~%-]+)$")
    end
    if not verifier or #verifier < 43 or #verifier > 128 then
      return bad_request("Invalid PKCE verifier", expired_pkce)
    end
    form = form .. "&code_verifier=" .. rfc3986_encode(verifier)
  end

  local response = post_token(conf, ctx, client_code, conf.token_endpoint, form)
  if not response then
    return json_response(502, bad_gateway)
  end
  if response.status ~= 200 then
    if expired_pkce and response.status >= 400 and response.status < 500 and response.status ~= 429 then
      core.response.set_header("Set-Cookie", expired_pkce)
    end
    return upstream_error(response)
  end

  local data = token_data(response)
  if not data or (data.state ~= nil and not query_string(data.state)) then
    return json_response(502, bad_gateway)
  end
  local cookies = {cookie(conf, client_code, "session", data.sid, data.ttl)}
  if conf.refresh_token_cookie and data.refreshToken ~= nil then
    if not valid_cookie_value(data.refreshToken) or not valid_ttl(data.refreshTtl) then
      return json_response(502, bad_gateway)
    end
    cookies[#cookies + 1] = cookie(conf, client_code, "refresh", data.refreshToken, data.refreshTtl)
  end
  if expired_pkce then
    cookies[#cookies + 1] = expired_pkce
  end
  local redirect_state = data.state
  if conf.pkce_enabled and preserve_state == "0" then
    redirect_state = nil
  end
  core.response.set_header("Set-Cookie", #cookies == 1 and cookies[1] or cookies)
  return redirect(redirect_location(redirect_url, data.sid, redirect_state, conf.append_token_query))
end

local function refresh(conf, ctx, client_code)
  local request_origin = ngx.var.http_origin
  if ngx.var.http_sec_fetch_site == "cross-site"
    or (request_origin ~= nil and not redirect_allowed(conf, request_origin)) then
    return json_response(403, {code = "COMMON.FORBIDDEN", message = "Cross-site refresh request forbidden"})
  end

  local refresh_token = read_cookie(ngx.var.http_cookie, cookie_name(client_code, "refresh"))
  if not valid_cookie_value(refresh_token) then
    return json_response(401, {code = "AUTH.UNAUTHORIZED", message = "Missing refresh token"})
  end
  local response = post_token(conf, ctx, client_code, conf.token_refresh_endpoint,
    "refresh_token=" .. rfc3986_encode(refresh_token))
  if not response then
    return json_response(502, bad_gateway)
  end
  if response.status ~= 200 then
    if response.status == 401 then
      core.response.set_header("Set-Cookie", {
        cookie(conf, client_code, "session", "", 0),
        cookie(conf, client_code, "refresh", "", 0),
      })
    end
    return upstream_error(response)
  end

  local data = token_data(response)
  if not data or not valid_cookie_value(data.refreshToken) or not valid_ttl(data.refreshTtl) then
    return json_response(502, bad_gateway)
  end
  core.response.set_header("Set-Cookie", {
    cookie(conf, client_code, "session", data.sid, data.ttl),
    cookie(conf, client_code, "refresh", data.refreshToken, data.refreshTtl),
  })
  return json_response(200, {code = 200, message = "success", data = {ttl = data.ttl, refreshTtl = data.refreshTtl}})
end

local modes = {
  callback = {
    method = "GET",
    handle = callback,
    required = {"client_secret", "token_endpoint"},
    forbidden = {"authorize_endpoint", "token_refresh_endpoint"},
  },
  login = {
    method = "GET",
    handle = login,
    required = {"authorize_endpoint"},
    forbidden = {"client_secret", "token_endpoint", "token_refresh_endpoint", "refresh_cookie_path"},
  },
  refresh = {
    method = "POST",
    handle = refresh,
    required = {"client_secret", "token_refresh_endpoint", "refresh_cookie_path"},
    forbidden = {"token_endpoint", "authorize_endpoint"},
  },
}

function _M.check_schema(conf)
  local ok, err = core.schema.check(schema, conf)
  if not ok then
    return false, err
  end

  local name = conf.mode or "callback"
  local mode = modes[name]
  for _, field in ipairs(mode.required) do
    if conf[field] == nil then
      return false, field .. " is required in " .. name .. " mode"
    end
  end
  for _, field in ipairs(mode.forbidden) do
    if conf[field] ~= nil then
      return false, field .. " is forbidden in " .. name .. " mode"
    end
  end
  if name == "login" and (conf.refresh_token_cookie or conf.append_token_query) then
    return false, "refresh_token_cookie and append_token_query must be false in login mode"
  end
  if name == "refresh" and (conf.pkce_enabled or conf.append_token_query) then
    return false, "pkce_enabled and append_token_query must be false in refresh mode"
  end
  if name == "callback" and conf.refresh_token_cookie and not conf.refresh_cookie_path then
    return false, "refresh_cookie_path is required when refresh_token_cookie is true"
  end
  if conf.refresh_cookie_path and conf.refresh_cookie_path:match("^/+$") then
    return false, "refresh_cookie_path must not be the root path"
  end
  for _, field in ipairs({"pkce_cookie_path", "refresh_cookie_path"}) do
    if conf[field] and conf[field]:find("[;%c]") then
      return false, field .. " contains an invalid cookie path character"
    end
  end
  return true
end

function _M.access(conf, ctx)
  core.response.set_header("Cache-Control", "no-store", "Pragma", "no-cache", "Referrer-Policy", "no-referrer")
  local name = conf.mode or "callback"
  local mode = modes[name]
  local client_code = rfc3986_encode(conf.client_code)
  if ngx.req.get_method() ~= mode.method then
    core.response.set_header("Allow", mode.method)
    return json_response(405, {code = "COMMON.METHOD_NOT_ALLOWED", message = "Method Not Allowed"})
  end
  return mode.handle(conf, ctx, client_code)
end

return _M
