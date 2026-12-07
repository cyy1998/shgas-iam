local core = require("apisix.core")
local http = require("resty.http")
local cjson = require("cjson.safe")
local ngx = ngx

local schema = {
    type = "object",
    properties = {
        client_code = {type = "string", minLength = 1, maxLength = 64},
        client_secret = {type = "string", minLength = 1, maxLength = 255},
        token_endpoint = {type = "string", pattern = [[^https?://\S+$]]},
        allowed_redirect_origins = {
            type = "array",
            minItems = 1,
            uniqueItems = true,
            items = {type = "string", pattern = [[^https?://[^/?#\s]+$]]},
        },
        cookie_secure = {anyOf = {{enum = {"auto"}}, {type = "boolean"}}, default = "auto"},
        append_token_query = {type = "boolean", default = false},
        timeout_ms = {type = "integer", minimum = 500, maximum = 15000, default = 5000},
        ssl_verify = {type = "boolean", default = true},
    },
    required = {"client_code", "client_secret", "token_endpoint"},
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

function _M.check_schema(conf)
    return core.schema.check(schema, conf)
end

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

local function json_error(status, body)
    core.response.set_header("Content-Type", "application/json")
    return core.response.exit(status, body)
end

local function bad_request(message)
    return json_error(400, {code = "COMMON.BAD_REQUEST", message = message})
end

local function query_string(value)
    return type(value) == "string" and not value:find("[\r\n]")
end

local function log_exchange_failure(premature)
    if not premature then
        core.log.error("iam-sso-callback token endpoint request failed")
    end
end

function _M.access(conf, ctx)
    core.response.set_header("Cache-Control", "no-store", "Pragma", "no-cache")
    if ngx.req.get_method() ~= "GET" then
        core.response.set_header("Allow", "GET")
        return json_error(405, {code = "COMMON.METHOD_NOT_ALLOWED", message = "Method Not Allowed"})
    end

    local args, args_err = ngx.req.get_uri_args()
    if args_err then
        return bad_request("Invalid query parameters")
    end
    local code, redirect_url = args.code, args.redirectUrl
    if not query_string(code) or code == "" then
        return bad_request("Invalid code")
    end
    if not query_string(redirect_url) or redirect_url == "" or not redirect_allowed(conf, redirect_url) then
        return bad_request("Invalid redirectUrl")
    end
    if args.client ~= nil and args.client ~= conf.client_code then
        return bad_request("Invalid client")
    end
    if args.state ~= nil and not query_string(args.state) then
        return bad_request("Invalid state")
    end

    local transport_client_code = rfc3986_encode(conf.client_code)
    local httpc = http.new()
    local response
    if httpc then
        httpc:set_timeout(conf.timeout_ms or 5000)
        response = httpc:request_uri(conf.token_endpoint, {
            method = "POST",
            headers = {
                ["Content-Type"] = "application/x-www-form-urlencoded",
                ["Authorization"] = "Basic " .. ngx.encode_base64(transport_client_code .. ":" .. conf.client_secret),
                ["X-Request-Id"] = ngx.var.http_x_request_id or ctx.var.request_id
                    or ngx.req.get_headers()["X-Request-Id"],
                ["traceparent"] = ngx.var.http_traceparent,
                ["X-Real-IP"] = ngx.var.remote_addr,
                ["X-Forwarded-For"] = ngx.var.remote_addr,
            },
            body = "code=" .. rfc3986_encode(code) .. "&redirect_uri=" .. rfc3986_encode(redirect_url),
            ssl_verify = conf.ssl_verify ~= false,
        })
    end
    if not response then
        -- Nginx appends the raw request line to logs emitted in the request context.
        ngx.timer.at(0, log_exchange_failure)
        return json_error(502, bad_gateway)
    end

    local body = cjson.decode(response.body)
    if response.status ~= 200 then
        local retry_after = response.headers["Retry-After"]
        if type(retry_after) == "string" then
            core.response.set_header("Retry-After", retry_after)
        end
        local status = response.status >= 400 and response.status < 600 and response.status or 502
        if type(body) == "table" and (type(body.code) == "string" or type(body.code) == "number")
            and type(body.message) == "string" then
            return json_error(status, {code = body.code, message = body.message})
        end
        return json_error(status, bad_gateway)
    end

    local data = type(body) == "table" and body.code == 200 and body.data
    if type(data) ~= "table" or type(data.sid) ~= "string" or data.sid == ""
        or data.sid:find('[%c%s",;\\]') or type(data.ttl) ~= "number"
        or not (data.ttl > 0 and data.ttl < math.huge)
        or (data.state ~= nil and not query_string(data.state)) then
        return json_error(502, bad_gateway)
    end

    local secure = conf.cookie_secure
    if secure == nil or secure == "auto" then
        secure = ngx.var.scheme == "https" or ngx.var.http_x_forwarded_proto == "https"
    end
    local cookie = "local_" .. transport_client_code .. "_session=" .. data.sid
        .. "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" .. math.floor(data.ttl)
    if secure then
        cookie = cookie .. "; Secure"
    end
    core.response.set_header("Set-Cookie", cookie,
        "Location", redirect_location(redirect_url, data.sid, data.state, conf.append_token_query),
        "Content-Length", "0")
    ngx.status = ngx.HTTP_MOVED_TEMPORARILY
    ngx.send_headers()
    return ngx.exit(ngx.HTTP_OK)
end

return _M
