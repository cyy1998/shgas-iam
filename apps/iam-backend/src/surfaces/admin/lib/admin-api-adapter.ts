import type { AdminAuthorizedOperation, AdminOperationId } from "@backend/directory/authorization/admin";
import type { AdminAuditContext } from "@backend/platform/runtime/audit";
import { AuthzForbiddenError } from "@backend/platform/runtime/errors";
import { mapCustomErrorToTRPCError, publicProcedure } from "@backend/surfaces/admin/lib/trpc";
import type { AdminAuthenticatedActor } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { createAdminAuditContext } from "@backend/surfaces/admin/middlewares/audit-context";
import type { z } from "zod";

export type AdminApiOperationType = "query" | "mutation";

const ADMIN_OPERATION_ID = Symbol.for("@iam/admin-api/admin-operation-id");
const ADMIN_OPERATION_NO_STORE = Symbol.for("@iam/admin-api/admin-operation-no-store");

export function getAdminOperationId(value: unknown): AdminOperationId | null {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return null;
  return (value as { [ADMIN_OPERATION_ID]?: AdminOperationId })[ADMIN_OPERATION_ID] ?? null;
}

export function isAdminOperationNoStore(value: unknown): boolean {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return false;
  return (value as { [ADMIN_OPERATION_NO_STORE]?: boolean })[ADMIN_OPERATION_NO_STORE] === true;
}

function tagAdminOperation<T>(value: T, operationId: AdminOperationId, noStore = false): T {
  Object.defineProperty(value as object, ADMIN_OPERATION_ID, {
    configurable: false,
    enumerable: false,
    value: operationId,
    writable: false,
  });
  if (noStore) {
    Object.defineProperty(value as object, ADMIN_OPERATION_NO_STORE, {
      configurable: false,
      enumerable: false,
      value: true,
      writable: false,
    });
  }
  return value;
}

export interface AdminApiOperationContext {
  readonly actor: AdminAuthenticatedActor;
  readonly authorization: AdminAuthorizedOperation;
  readonly auditContext: AdminAuditContext;
}

type MaybePromise<T> = T | Promise<T>;

type AdminApiOperationHandler<TSchema extends z.ZodTypeAny, TOutput> = (
  input: z.infer<TSchema>,
  context: AdminApiOperationContext,
) => MaybePromise<TOutput>;

export interface AdminApiOperationConfig<TSchema extends z.ZodTypeAny, TOutput> {
  type: AdminApiOperationType;
  operationId: AdminOperationId;
  input: TSchema;
  noStore?: boolean;
  handler: AdminApiOperationHandler<TSchema, TOutput>;
}

type AdminApiOperationDefinition<TSchema extends z.ZodTypeAny, TOutput> = Omit<
  AdminApiOperationConfig<TSchema, TOutput>,
  "type"
>;

function createAdminApiOperationBase<TSchema extends z.ZodTypeAny, TOutput>(
  config: AdminApiOperationDefinition<TSchema, TOutput>,
) {
  const resolver = async (opts: { input: unknown; ctx: AdminApiOperationContext }) => {
    try {
      return await config.handler(opts.input as z.infer<TSchema>, opts.ctx);
    } catch (err) {
      mapCustomErrorToTRPCError(err);
    }
  };

  const authorizedProcedure = publicProcedure.use(async (opts) => {
    const { actor, authorizationPolicy, auditContext, memoizeHrScope } = opts.ctx;
    let authorization: AdminAuthorizedOperation;
    try {
      if (!actor || !authorizationPolicy) throw new AuthzForbiddenError("无管理端操作权限");
      authorization = await authorizationPolicy.assertOperationAllowed(
        { actor, operationId: config.operationId, operationInput: await opts.getRawInput() },
        memoizeHrScope,
      );
    } catch (err) {
      mapCustomErrorToTRPCError(err);
    }
    const operationContext: AdminApiOperationContext = {
      actor,
      authorization,
      auditContext: auditContext ?? createAdminAuditContext(actor),
    };
    return opts.next({ ctx: operationContext });
  });

  return {
    handler: config.handler,
    input: config.input,
    authorizedProcedure,
    resolver,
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
        config.noStore,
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
        config.noStore,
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
