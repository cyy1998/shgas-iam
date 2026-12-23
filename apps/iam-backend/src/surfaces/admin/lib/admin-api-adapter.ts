import type { AdminAuthorizedOperation, AdminOperationId } from "@backend/directory/authorization/admin";
import type { AdminAuditContext } from "@backend/platform/runtime/audit";
import { AuthzForbiddenError } from "@backend/platform/runtime/errors";
import { mapCustomErrorToTRPCError, publicProcedure } from "@backend/surfaces/admin/lib/trpc";
import type { AdminAuthenticatedActor } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { createAdminAuditContext } from "@backend/surfaces/admin/middlewares/audit-context";
import type { z } from "zod";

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

interface AdminApiOperationConfig<TSchema extends z.ZodType, TOutput> {
  operationId: AdminOperationId;
  input: TSchema;
  noStore?: boolean;
  handler: (input: z.infer<TSchema>, context: AdminApiOperationContext) => TOutput | Promise<TOutput>;
}

function authorizedProcedure(operationId: AdminOperationId) {
  return publicProcedure.use(async (opts) => {
    const { actor, authorizationPolicy, auditContext, memoizeHrScope } = opts.ctx;
    let authorization: AdminAuthorizedOperation;
    try {
      if (!actor || !authorizationPolicy) throw new AuthzForbiddenError("无管理端操作权限");
      authorization = await authorizationPolicy.assertOperationAllowed(
        { actor, operationId, operationInput: await opts.getRawInput() },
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
}

function createResolver<TSchema extends z.ZodType, TOutput>(config: AdminApiOperationConfig<TSchema, TOutput>) {
  return async ({ input, ctx }: { input: unknown; ctx: AdminApiOperationContext }) => {
    try {
      return await config.handler(input as z.infer<TSchema>, ctx);
    } catch (err) {
      mapCustomErrorToTRPCError(err);
    }
  };
}

export function defineAdminApiQueryOperation<TSchema extends z.ZodType, TOutput>(
  config: AdminApiOperationConfig<TSchema, TOutput>,
) {
  const procedure = authorizedProcedure(config.operationId).input(config.input).query(createResolver(config));
  return tagAdminOperation(procedure, config.operationId, config.noStore);
}

export function defineAdminApiMutationOperation<TSchema extends z.ZodType, TOutput>(
  config: AdminApiOperationConfig<TSchema, TOutput>,
) {
  const procedure = authorizedProcedure(config.operationId).input(config.input).mutation(createResolver(config));
  return tagAdminOperation(procedure, config.operationId, config.noStore);
}
