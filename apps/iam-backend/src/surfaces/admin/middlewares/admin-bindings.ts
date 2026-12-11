import type { AdminAuthorizationActor } from "@backend/directory/authorization/admin";
import type { BaseVariables } from "@backend/platform/http/types/lib";

export interface AdminAuthenticatedActor extends AdminAuthorizationActor {
  readonly name: string | null;
  readonly principalSessionId: string | null;
}

export type AdminVariables = BaseVariables & {
  adminActor?: AdminAuthenticatedActor;
};

export type AdminBindings = {
  Variables: AdminVariables;
};
