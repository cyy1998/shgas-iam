import type { LoggerOptions, TransportTargetOptions } from "pino";
import pino from "pino";
import type { z } from "zod";
import type { logFormatSchema } from "../env-schema";

export type LogLevel = "info" | "warn" | "error";

export const LoggerSourceApp = {
  Api: "iam-api",
  AuthApi: "auth-api",
  SsoApi: "sso-api",
  IntegrationApi: "integration-api",
  AdminApi: "iam-admin-api",
  Worker: "iam-worker",
  Ops: "iam-ops",
} as const;

export type LoggerSourceAppValue = (typeof LoggerSourceApp)[keyof typeof LoggerSourceApp];

export type LogFormat = z.output<ReturnType<typeof logFormatSchema>>;

export type ResolvedLogFormat = Exclude<LogFormat, "auto">;

export type LoggerConfig = {
  nodeEnv: string;
  logLevel?: string;
  logFormat?: LogFormat;
  sourceApp?: LoggerSourceAppValue;
  extraRedactPaths?: readonly string[];
};

export const IAM_LOG_REDACT_PATHS = [
  "authorization",
  "Authorization",
  "cookie",
  "Cookie",
  "set-cookie",
  "Set-Cookie",
  "refreshToken",
  "refresh_token",
  "*.authorization",
  "*.Authorization",
  "*.cookie",
  "*.Cookie",
  "*.set-cookie",
  "*.Set-Cookie",
  "*.password",
  "*.Password",
  "*.token",
  "*.Token",
  "*.accessToken",
  "*.idToken",
  "*.refreshToken",
  "*.refresh_token",
  "*.access_token",
  "*.id_token",
  "*.clientSecret",
  "*.client_secret",
  "*.sid",
  "*.secret",
  "*.privateKey",
  "*.verificationCode",
  "req.headers.authorization",
  "req.headers.cookie",
  "res.headers.set-cookie",
  "err.config.headers.Authorization",
  "err.config.headers.authorization",
  "err.response.config.headers.Authorization",
  "err.response.config.headers.authorization",
] as const;

export const SystemLogEvent = {
  ApiErrorHandled: "api.error.handled",
  ApiErrorUnhandled: "api.error.unhandled",
  HttpRequestCompleted: "http.request.completed",
  HumanVerificationMissing: "human_verification.token.missing",
  HumanVerificationMismatch: "human_verification.token.action_mismatch",
  HumanVerificationFailed: "human_verification.token.validation_failed",
  HumanVerificationValidated: "human_verification.token.validated",
  HumanVerificationRequired: "human_verification.required",
  RedirectPatternInvalid: "sso.redirect_pattern.invalid",
  SubjectFactsOperationObserved: "subject_facts.operation.observed",
  PublicSmsDeliveryUnconfirmed: "auth.sms_code.delivery_unconfirmed",
  PasswordResetRevocationUnconfirmed: "auth.password_reset.revocation_unconfirmed",
  PasswordResetRevocationAuditFailed: "auth.password_reset.revocation_audit_failed",
  PasswordResetRevocationAuditFailedAfterEffect: "auth.password_reset.revocation_audit_failed_after_effect",
  AdminLoginStateAuditFallback: "admin.login_state.audit_fallback",
  AdminAuthorizationDenied: "admin.authorization.denied",
  InternalAuthzChecked: "auth.internal_authorization.checked",
} as const;

function resolveLogFormat(logFormat: LogFormat = "auto", nodeEnv: string): ResolvedLogFormat {
  if (logFormat !== "auto") return logFormat;
  return nodeEnv === "development" ? "pretty" : "json";
}

function mergeRedactPaths(extraRedactPaths: readonly string[] = []) {
  return [...new Set([...IAM_LOG_REDACT_PATHS, ...extraRedactPaths])];
}

export function buildLoggerOptions(config: LoggerConfig): LoggerOptions {
  return {
    level: config.logLevel || "info",
    redact: {
      paths: mergeRedactPaths(config.extraRedactPaths),
      censor: "[REDACTED]",
    },
  };
}

function buildLoggerTransportTargets(config: LoggerConfig): TransportTargetOptions[] | undefined {
  const level = config.logLevel || "info";
  if (resolveLogFormat(config.logFormat, config.nodeEnv) === "pretty") {
    return [{ target: "pino-pretty", level, options: {} }];
  }
  return undefined;
}

export function createLogger(config: LoggerConfig) {
  const transportTargets = buildLoggerTransportTargets(config);
  const logger = transportTargets
    ? pino(buildLoggerOptions(config), pino.transport({ targets: transportTargets }))
    : pino(buildLoggerOptions(config));
  return config.sourceApp ? logger.child({ sourceApp: config.sourceApp }) : logger;
}

export type LoggerBindingsReader = {
  bindings?: () => Record<string, unknown>;
};

export function getLoggerSourceApp(
  logger: LoggerBindingsReader | undefined,
  fallback: LoggerSourceAppValue | string = LoggerSourceApp.Api,
) {
  const sourceApp = logger?.bindings?.().sourceApp;
  return typeof sourceApp === "string" ? sourceApp : fallback;
}
