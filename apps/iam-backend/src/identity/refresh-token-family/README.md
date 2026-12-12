# Refresh Token Family

轮换后的短时间内，网络重试与令牌重放难以区分。宽限缓存让同一次请求可以重新取得响应。会话撤销依赖在线校验，单看令牌族记录无法证明当前仍有访问许可。见[轮换、重放与失效测试](../../../test-integration/identity/refresh-token-family/refresh-token-family.integration.test.ts)。
