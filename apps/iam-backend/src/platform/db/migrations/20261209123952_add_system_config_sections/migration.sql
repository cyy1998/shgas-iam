CREATE TABLE "system_config_section" (
	"id" serial PRIMARY KEY,
	"section_key" varchar(64) NOT NULL CONSTRAINT "system_config_section_key_unique" UNIQUE,
	"value" jsonb NOT NULL,
	"version" bigint DEFAULT 1 NOT NULL,
	"create_time" timestamp DEFAULT now() NOT NULL,
	"update_time" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "system_config_section_key_check" CHECK ("section_key" IN ('login_restriction', 'sms_challenge', 'human_verification', 'session', 'account_policy', 'purveyor_registration')),
	CONSTRAINT "system_config_section_version_check" CHECK ("version" >= 1),
	CONSTRAINT "system_config_section_value_object_check" CHECK (jsonb_typeof("value") = 'object')
);
--> statement-breakpoint
INSERT INTO "system_config_section" ("section_key", "value", "version") VALUES
	('login_restriction', '{"failureThreshold":5,"failureWindowSeconds":1800,"restrictionDurationSeconds":1800}', 1),
	('sms_challenge', '{"ttlSeconds":300,"maxAttempts":5,"cooldownSeconds":60,"hourlyLimit":5,"dailyLimit":10,"sendIpRateLimit":10,"sendIpWindowMs":60000}', 1),
	('human_verification', '{"capEnabled":true,"imageCaptchaEnabled":true,"windowSeconds":600,"loginFailureThreshold":3,"lookupThreshold":20,"capChallengeCount":50,"capChallengeDifficulty":4,"imageCaptchaIpRateLimit":120}', 1),
	('session', '{"userSessionTtlSeconds":86400,"clientSessionTtlSeconds":86400}', 1),
	('account_policy', '{"generatedPasswordLength":8}', 1),
	('purveyor_registration', '{"portalUrl":"https://tender.shgas.com.cn/tender-portal/","welcomeSignName":"上海燃气有限公司","defaultPositionCode":"P001"}', 1)
ON CONFLICT ("section_key") DO NOTHING;
