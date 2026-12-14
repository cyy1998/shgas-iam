local core = require("apisix.core")
local http = require("resty.http")
local cjson = require("cjson.safe")
local ngx = ngx

local schema = {
  type = "object",
  properties = {
    authz_endpoint = {type = "string", pattern = [[^https?://\S+$]]},
    allowed_clients = {
      type = "array",
      minItems = 1,
      uniqueItems = true,
      items = {type = "string", minLength = 1, maxLength = 256},
    },
    strip_apikey = {type = "boolean", default = true},
    timeout_ms = {type = "integer", minimum = 500, maximum = 15000, default = 3000},
    ssl_verify = {type = "boolean", default = true},
  },
  required = {"authz_endpoint"},
  additionalProperties = false,
}

local _M = {
  version = 0.1,
  priority = 998,
  name = "iam-internal-auth",
  schema = schema,
}

local function valid_client_code(code)
  return type(code) == "string" and ngx.re.find(code, [[\A.{1,64}\z]], "josu")
end

function _M.check_schema(conf)
  local ok, err = core.schema.check(schema, conf)
  if not ok then
    return false, err
  end
  local endpoint = conf.authz_endpoint
  local authority = [[^https?://(?:\[[a-fA-F0-9:.]+\]|[^\[\]:/?\s]+)(?::\d+)?(?:[/?]|$)]]
  if endpoint:find("[%c@#\\]") or not ngx.re.find(endpoint, authority, "jo") then
    return false, "authz_endpoint requires a host and cannot contain credentials or a fragment"
  end
  if conf.allowed_clients then
    for _, code in ipairs(conf.allowed_clients) do
      if not valid_client_code(code) then
        return false, "allowed_clients entries must contain 1 to 64 UTF-8 characters"
      end
    end
  end
  return true
end

local client_info_headers = {"x-client-info", "x_client_info", "x-client_info", "x_client-info"}

local function clean_header(value)
  if type(value) == "string" and value ~= "" and not value:find("[%c]") then
    return value
  end
  return nil
end

local function reject(status, body, content_type)
  core.response.set_header("Cache-Control", "no-store", "Pragma", "no-cache",
    "Content-Type", content_type or "application/json")
  return core.response.exit(status, body)
end

local function single_header(headers, name)
  if type(headers) ~= "table" then
    return nil
  end
  local value
  for key, entry in pairs(headers) do
    if key:lower() == name then
      if value or type(entry) ~= "string" or entry == "" then
        return nil
      end
      value = entry
    end
  end
  return value
end

local function read_identity(raw)
  local decoded = raw and ngx.decode_base64(raw)
  if not decoded or ngx.encode_base64(decoded) ~= raw then
    return nil
  end
  local identity = cjson.decode(decoded)
  if type(identity) ~= "table" or identity.version ~= 1 or not valid_client_code(identity.clientCode)
    or type(identity.clientName) ~= "string" or not ngx.re.find(identity.clientName, [[\A.*\z]], "josu") then
    return nil
  end
  for key in pairs(identity) do
    if key ~= "version" and key ~= "clientCode" and key ~= "clientName" then
      return nil
    end
  end
  return identity
end

local function allowed(clients, code)
  for _, client in ipairs(clients) do
    if client == code then
      return true
    end
  end
  return false
end

local function authorize(conf, ctx, apikey)
  local httpc = http.new()
  if not httpc then
    return nil
  end
  httpc:set_timeout(conf.timeout_ms or 3000)
  local ip = ngx.var.remote_addr
  local request_id = clean_header(ngx.var.http_x_request_id)
    or clean_header(ctx.var.apisix_request_id)
    or clean_header(ctx.var.request_id)
  return httpc:request_uri(conf.authz_endpoint, {
    method = "GET",
    ssl_verify = conf.ssl_verify ~= false,
    headers = {
      apikey = apikey,
      ["IP-Chain"] = ip,
      ["X-Real-IP"] = ip,
      ["X-Forwarded-For"] = ip,
      ["X-Forwarded-Uri"] = ctx.var.request_uri or ngx.var.request_uri,
      ["X-Forwarded-Method"] = ngx.req.get_method(),
      ["X-Request-Id"] = request_id,
      traceparent = clean_header(ngx.var.http_traceparent),
    },
  })
end

-- Keep the raw request line out of Nginx error logs.
local function log_failure(premature, message)
  if not premature then
    core.log.error(message)
  end
end

function _M.access(conf, ctx)
  for _, name in ipairs(client_info_headers) do
    core.request.set_header(ctx, name, nil)
  end
  local apikey = clean_header(ngx.req.get_headers(0).apikey)
  if not apikey then
    return reject(401, {code = "AUTH.UNAUTHORIZED", message = "非法访问"})
  end

  local res = authorize(conf, ctx, apikey)
  if not res then
    ngx.timer.at(0, log_failure, "iam-internal-auth authz endpoint request failed")
    return reject(503, {code = "COMMON.SERVICE_UNAVAILABLE", message = "内部鉴权服务暂不可用"})
  end
  if res.status ~= 200 then
    if type(res.status) ~= "number" or res.status < 400 or res.status >= 600 then
      ngx.timer.at(0, log_failure, "iam-internal-auth unexpected authz status")
      return reject(502, {code = "COMMON.BAD_GATEWAY", message = "内部鉴权响应异常"})
    end
    local retry_after = single_header(res.headers, "retry-after")
    if retry_after then
      core.response.set_header("Retry-After", retry_after)
    end
    return reject(res.status, res.body, single_header(res.headers, "content-type"))
  end

  local raw = single_header(res.headers, "x-client-info")
  local identity = read_identity(raw)
  if not identity then
    ngx.timer.at(0, log_failure, "iam-internal-auth invalid X-Client-Info response")
    return reject(502, {code = "COMMON.BAD_GATEWAY", message = "内部鉴权响应异常"})
  end
  if conf.allowed_clients and not allowed(conf.allowed_clients, identity.clientCode) then
    return reject(403, {code = "COMMON.FORBIDDEN", message = "当前应用无权访问该接口"})
  end

  if conf.strip_apikey ~= false then
    core.request.set_header(ctx, "apikey", nil)
  end
  ngx.req.set_header("X-Client-Info", raw)
  if ctx and ctx.var then
    ctx.var.http_x_client_info = nil
  end
end

return _M
