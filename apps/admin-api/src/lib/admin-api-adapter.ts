import { mapCustomErrorToTRPCError, publicProcedure } from "@admin-api/lib/trpc";
import { authorizeAdminOperationForContext } from "@admin-api/services/admin-authorization/admin-authorization.context";
import type { AdminOperationId } from "@admin-api/services/admin-authorization/admin-operation.registry";
import type { ApiEnvelope } from "@iam/contracts-core/http";
import * as resp from "@iam/contracts-core/http";
import type { Context, Env, TypedResponse } from "hono";
import type { JSONParsed } from "hono/utils/types";
import type { z } from "zod";

export type AdminApiOperationType = "query" | "mutation";

const ADMIN_OPERATION_ID = Symbol.for("@iam/admin-api/admin-operation-id");

export function getAdminOperationId(value: unknown): AdminOperationId | null {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return null;
  return (value as { [ADMIN_OPERATION_ID]?: AdminOperationId })[ADMIN_OPERATION_ID] ?? null;
}

function tagAdminOperation<T>(value: T, operationId: AdminOperationId): T {
  Object.defineProperty(value as object, ADMIN_OPERATION_ID, {
    configurable: false,
    enumerable: false,
    value: operationId,
    writable: false,
  });
  return value;
}

export type AdminApiOperationContext = {
  hono: Context;
};

export type AdminApiRestContext = Context<
  Env,
  string,
  {
    out: {
      json: unknown;
      param: Record<string, unknown>;
      query: Record<string, unknown>;
    };
  }
>;

type MaybePromise<T> = T | Promise<T>;

type HandlerReturn<THandler> = THandler extends (...args: infer _Args) => infer TReturn ? TReturn : never;

type AdminApiGeneratedRestResponse<TOutput> = Response &
  TypedResponse<JSONParsed<ApiEnvelope<Awaited<TOutput>, 200>>, 200, "json">;

type AdminApiGeneratedRestHandler<TOutput> = (
  c: AdminApiRestContext,
) => Promise<AdminApiGeneratedRestResponse<TOutput>>;

type AdminApiRestHandlerCompatibility<THandler, TOutput> =
  AdminApiGeneratedRestResponse<TOutput> extends Awaited<HandlerReturn<THandler>>
    ? []
    : ["Admin REST handler response is not assignable to route response schema"];

type AdminApiOperationHandler<TSchema extends z.ZodTypeAny, TOutput> = (
  input: z.infer<TSchema>,
  context: AdminApiOperationContext,
) => MaybePromise<TOutput>;

export interface AdminApiOperationConfig<TSchema extends z.ZodTypeAny, TOutput> {
  type: AdminApiOperationType;
  operationId: AdminOperationId;
  input: TSchema;
  restInput: (c: AdminApiRestContext) => z.infer<TSchema>;
  handler: AdminApiOperationHandler<TSchema, TOutput>;
}

type AdminApiOperationDefinition<TSchema extends z.ZodTypeAny, TOutput> = Omit<
  AdminApiOperationConfig<TSchema, TOutput>,
  "type"
>;

/**
 * Use this for admin REST/tRPC operations where the adapter only assembles input,
 * forwards Hono context, and wraps protocol responses. Keep complex orchestration in service code.
 */
function createAdminApiOperationBase<TSchema extends z.ZodTypeAny, TOutput>(
  config: AdminApiOperationDefinition<TSchema, TOutput>,
) {
  async function authorize(operationInput: unknown, context: AdminApiOperationContext) {
    await authorizeAdminOperationForContext(context.hono, {
      operationId: config.operationId,
      operationInput,
    });
  }

  async function run(input: z.infer<TSchema>, context: AdminApiOperationContext) {
    await authorize(input, context);
    const parsedInput = config.input.parse(input);
    return config.handler(parsedInput, context);
  }

  function toHandler<THandler = AdminApiGeneratedRestHandler<TOutput>>(
    ..._compatibility: AdminApiRestHandlerCompatibility<THandler, TOutput>
  ): THandler {
    const handler = async (c: AdminApiRestContext) => {
      const data = await run(config.restInput(c), { hono: c });
      return c.json(resp.ok(data), 200);
    };
    return tagAdminOperation(handler, config.operationId) as unknown as THandler;
  }

  const resolver = async (opts: { input: unknown; ctx: AdminApiOperationContext }) => {
    try {
      return await run(opts.input as z.infer<TSchema>, opts.ctx);
    } catch (err) {
      mapCustomErrorToTRPCError(err);
    }
  };

  const authorizedProcedure = publicProcedure.use(async (opts) => {
    try {
      await authorize(await opts.getRawInput(), opts.ctx);
    } catch (err) {
      mapCustomErrorToTRPCError(err);
    }
    return opts.next();
  });

  return {
    handler: config.handler,
    input: config.input,
    authorizedProcedure,
    resolver,
    restInput: config.restInput,
    run,
    toHandler,
  };
}

export function defineAdminApiQueryOperation<TSchema extends z.ZodTypeAny, TOutput>(
  config: AdminApiOperationDefinition<TSchema, TOutput>,
) {
  const operation = createAdminApiOperationBase(config);
  return {
    ...operation,
    toTRPC: () =>
      tagAdminOperation(
        operation.authorizedProcedure.input(config.input).query(operation.resolver),
        config.operationId,
      ),
    type: "query" as const,
  };
}

export function defineAdminApiMutationOperation<TSchema extends z.ZodTypeAny, TOutput>(
  config: AdminApiOperationDefinition<TSchema, TOutput>,
) {
  const operation = createAdminApiOperationBase(config);
  return {
    ...operation,
    toTRPC: () =>
      tagAdminOperation(
        operation.authorizedProcedure.input(config.input).mutation(operation.resolver),
        config.operationId,
      ),
    type: "mutation" as const,
  };
}

export function defineAdminApiOperation<TSchema extends z.ZodTypeAny, TOutput>(
  config: AdminApiOperationConfig<TSchema, TOutput>,
) {
  if (config.type === "query") {
    return defineAdminApiQueryOperation(config);
  }
  return defineAdminApiMutationOperation(config);
}
