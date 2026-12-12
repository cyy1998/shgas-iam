import type { AdminAuthorizedOperation } from "@backend/directory/authorization/admin";
import type { AdminAuditContext } from "@backend/platform/runtime/audit";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import type { AdminAuthenticatedActor, AdminBindings } from "@backend/surfaces/admin/middlewares/admin-bindings";
import type { Context } from "hono";
import { z } from "zod";

type IsEqual<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

defineAdminApiQueryOperation({
  operationId: "admin.authorization.capabilitySummary",
  input: z.strictObject({}),
  handler: (_input, context) => {
    type _Actor = Assert<IsEqual<typeof context.actor, AdminAuthenticatedActor>>;
    type _Authorization = Assert<IsEqual<typeof context.authorization, AdminAuthorizedOperation>>;
    type _Audit = Assert<IsEqual<typeof context.auditContext, AdminAuditContext>>;

    // @ts-expect-error Admin operation handlers have no Hono context.
    context.hono;
    return context.authorization.capabilitySummary();
  },
});

defineAdminApiQueryOperation({
  // @ts-expect-error The operation ID must be registered.
  operationId: "admin.unregistered.query",
  input: z.strictObject({}),
  handler: () => true,
});

defineAdminApiMutationOperation({
  // @ts-expect-error The operation ID must be registered.
  operationId: "admin.unregistered.mutation",
  input: z.strictObject({}),
  handler: () => true,
});

export function checkAdminBindings(context: Context<AdminBindings>, actor: AdminAuthenticatedActor) {
  context.set("adminActor", actor);
  const currentActor = context.get("adminActor");
  type _ActorBinding = Assert<IsEqual<typeof currentActor, AdminAuthenticatedActor | undefined>>;

  // @ts-expect-error The former identity DTO key is outside AdminBindings.
  context.get("userDetailDto");
  // @ts-expect-error The policy is injected at route composition.
  context.get("adminAuthorizationPolicy");
}
