import pino from "pino";
import type { GatewayLogLevel } from "./log-level";

const redactPaths = [
  "authorization",
  "Authorization",
  "cookie",
  "Cookie",
  "set-cookie",
  "Set-Cookie",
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
  "*.clientSecret",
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

export function createGatewayLogger(options?: { level?: GatewayLogLevel }) {
  return pino({
    level: options?.level ?? "info",
    redact: { paths: [...redactPaths], censor: "[REDACTED]" },
  }).child({ sourceApp: "iam-gateway" });
}
