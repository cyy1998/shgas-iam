import { getLoggerSourceApp } from "@backend/platform/runtime/logger";
import { serveStatic } from "@hono/bun";
import { Scalar as ScalarHonoAPIReference } from "@scalar/hono-api-reference";
import type { Context, MiddlewareHandler } from "hono";
import { requestId } from "hono/request-id";
import { pinoLogger } from "hono-pino";
import type { Logger } from "pino";
import { buildHttpRequestLogFields, getStatusLogLevel } from "../http/request-log";
import { createErrorHandler, type DescribeHandledError, type RedactLogPath } from "../middlewares/error-handler";
import notFound from "../middlewares/not-found-handler";
import { createRouter } from "./create-router";
import type { AppConfig } from "./define-config";
import { getRequestLogContext, getRequestLogger } from "./request-context";

type CreateAppOptions = {
  logger: Logger;
  redactLogPath?: RedactLogPath;
  describeHandledError?: DescribeHandledError;
};

function getResponseStatus(c: Context) {
  return (c.res as { status?: number }).status ?? 200;
}

function createIamRequestLogger(sourceApp: string, redactLogPath?: RedactLogPath): MiddlewareHandler {
  return async (c, next) => {
    const startedAt = performance.now();
    await next();
    const durationMs = Math.round(performance.now() - startedAt);
    const statusCode = getResponseStatus(c);
    const logger = getRequestLogger(c);
    const level = getStatusLogLevel(statusCode);
    const redactedPath = redactLogPath?.(c.req.path, c.req.method);

    logger?.[level](
      buildHttpRequestLogFields({
        sourceApp,
        ...getRequestLogContext(c, redactedPath),
        readHeader: (name) => c.req.header(name),
        statusCode,
        durationMs,
      }),
      "HTTP request completed",
    );
  };
}

const matchTierForRequestLog: MiddlewareHandler = (_c, next) => next();

export default function createApp(config: AppConfig, options: CreateAppOptions) {
  const app = createRouter();

  app.use("/static/*", serveStatic({ root: "./" }));

  app.use(requestId());
  app.use(pinoLogger({ pino: options.logger, http: false }));
  app.use(createIamRequestLogger(getLoggerSourceApp(options.logger), options.redactLogPath));

  app.notFound(notFound);
  app.onError(createErrorHandler(options.logger, options.redactLogPath, options.describeHandledError));

  if (config.openapi) {
    app.get(
      "/",
      ScalarHonoAPIReference({
        sources: config.tiers.map(({ name, title, basePath }, index) => ({
          title,
          slug: name,
          url: `${basePath.replace(/\/$/u, "")}/doc`,
          default: index === 0,
        })),
        authentication: { securitySchemes: {} },
      }),
    );
  }

  for (const tier of config.tiers) {
    const tierApp = createRouter().basePath(tier.basePath);
    if (config.openapi) {
      tierApp.doc31("/doc", { openapi: "3.1.0", info: { version: "1.0.0", title: tier.title } });
    }
    const middlewares = tier.middlewares?.length ? tier.middlewares : [matchTierForRequestLog];
    for (const middleware of middlewares) tierApp.use("/*", middleware);
    tierApp.route("/", tier.router);
    app.route("/", tierApp);
  }

  return app;
}
