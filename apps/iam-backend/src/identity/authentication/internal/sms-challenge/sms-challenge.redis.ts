export const reserveScript = `
local time = redis.call("TIME")
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local deadline = now + tonumber(ARGV[1])
if ARGV[2] ~= "" then deadline = math.min(deadline, tonumber(ARGV[2])) end
if deadline <= now then return { "expired", 0 } end

local cooldown = redis.call("PTTL", KEYS[2])
local reservation = redis.call("PTTL", KEYS[4])
if cooldown == -1 or reservation == -1 then return redis.error_reply("Invalid SMS reservation state") end
local wait = math.max(cooldown, reservation)
if wait >= 0 then return { "cooldown", math.max(1, wait) } end

local hour = 60 * 60 * 1000
local day = 24 * hour
local hourStart = "(" .. (now - hour)
redis.call("ZREMRANGEBYSCORE", KEYS[3], "-inf", now - day)
local hourlyLimit = tonumber(ARGV[8])
local dailyLimit = tonumber(ARGV[9])
local hourlyCount = redis.call("ZCOUNT", KEYS[3], hourStart, "+inf")
local dailyCount = redis.call("ZCARD", KEYS[3])
local hourWait = 0
local dayWait = 0
if hourlyCount >= hourlyLimit then
  local entry = redis.call("ZRANGEBYSCORE", KEYS[3], hourStart, "+inf", "WITHSCORES",
    "LIMIT", hourlyCount - hourlyLimit, 1)
  hourWait = tonumber(entry[2]) + hour - now
end
if dailyCount >= dailyLimit then
  local rank = dailyCount - dailyLimit
  local entry = redis.call("ZRANGE", KEYS[3], rank, rank, "WITHSCORES")
  dayWait = tonumber(entry[2]) + day - now
end
if dayWait > 0 and dayWait >= hourWait then return { "daily_limit", dayWait } end
if hourWait > 0 then return { "hourly_limit", hourWait } end

-- A resend must replace the previous code even if the first random candidate repeats it.
local previous = redis.call("HMGET", KEYS[1], "keyVersion", "digest")
local digest = ARGV[6]
local useAlternate = 0
for i = 12, #ARGV, 2 do
  if previous[1] == ARGV[i] and previous[2] == ARGV[i+1] then
    digest = ARGV[10]
    useAlternate = 1
    break
  end
end

redis.call("SET", KEYS[2], "1", "PX", ARGV[3])
redis.call("DEL", KEYS[1])
redis.call("HSET", KEYS[1],
  "sendId", ARGV[4], "state", "pending", "keyVersion", ARGV[5], "digest", digest,
  "attempts", 0, "maxAttempts", ARGV[7])
redis.call("PEXPIREAT", KEYS[1], deadline)
redis.call("SET", KEYS[4], ARGV[4], "PX", ARGV[11])
return { "reserved", deadline, useAlternate }
`;

export const cancelReservationScript = `
if redis.call("GET", KEYS[2]) == ARGV[1] then
  redis.call("DEL", KEYS[2])
end
if redis.call("HGET", KEYS[1], "sendId") == ARGV[1] then
  redis.call("DEL", KEYS[1])
end
return 1
`;

export const recordAttemptScript = `
local time = redis.call("TIME")
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
redis.call("ZADD", KEYS[1], "NX", now, ARGV[1])
redis.call("PEXPIRE", KEYS[1], 24 * 60 * 60 * 1000)
if redis.call("GET", KEYS[2]) == ARGV[1] then
  redis.call("DEL", KEYS[2])
end
return 1
`;

export const activateScript = `
if redis.call("HGET", KEYS[1], "sendId") ~= ARGV[1] then return -1 end
redis.call("HSET", KEYS[1], "state", "active")
return math.max(0, redis.call("PTTL", KEYS[2]))
`;

export const consumeScript = `
local record = redis.call("HMGET", KEYS[1], "state", "keyVersion", "digest", "maxAttempts", "attempts")
if record[1] ~= "active" then return "missing_or_expired" end

local maxAttempts = math.min(tonumber(record[4]), tonumber(ARGV[1]))
if tonumber(record[5] or "0") >= maxAttempts then
  redis.call("DEL", KEYS[1])
  return "exhausted"
end

local candidate
for i = 2, #ARGV, 2 do
  if ARGV[i] == record[2] then
    candidate = ARGV[i + 1]
    break
  end
end
if not candidate then return redis.error_reply("SMS challenge key version unavailable") end

local mismatch = 0
for i = 1, 64 do
  mismatch = bit.bor(mismatch, bit.bxor(string.byte(candidate, i), string.byte(record[3], i)))
end
if mismatch == 0 then
  redis.call("DEL", KEYS[1])
  return "verified"
end

local attempts = redis.call("HINCRBY", KEYS[1], "attempts", 1)
if attempts >= maxAttempts then
  redis.call("DEL", KEYS[1])
  return "exhausted"
end
return "invalid"
`;
