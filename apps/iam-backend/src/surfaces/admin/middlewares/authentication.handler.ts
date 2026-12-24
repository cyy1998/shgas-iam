import { UserNotFoundError } from "@backend/directory/domain/user";
import type { createAdminRootResolver } from "@backend/identity/session-management/admin";
import { expireSessionCookies, GLOBAL_SESSION_COOKIE_NAME } from "@backend/platform/http/http";
import { createSubjectAccessHttpAdapter } from "@backend/platform/http/http/subject-access";
import { AuthzForbiddenError, AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import type { Context, Next } from "hono";
import { getCookie } from "hono/cookie";
import type { AdminBindings } from "./admin-bindings";

const subjectAccessHttp = createSubjectAccessHttpAdapter();

export type AdminAuthenticationHandlers = ReturnType<typeof createAdminRootAuthenticationHandlers>;

export interface CreateAdminRootAuthenticationHandlersDeps {
  config: { allowedClientCodes: string[] };
  resolveRoot: ReturnType<typeof createAdminRootResolver>;
}

export function createAdminRootAuthenticationHandlers(deps: CreateAdminRootAuthenticationHandlersDeps) {
  async function adminAuthenticationHandler(c: Context<AdminBindings>, next: Next) {
    const clientCode = c.req.header("Client");
    if (!clientCode || !deps.config.allowedClientCodes.includes(clientCode))
      throw new AuthzForbiddenError("无管理端访问权限");

    const sessionCookie = getCookie(c, GLOBAL_SESSION_COOKIE_NAME);
    const token = sessionCookie ?? c.req.header("Authorization") ?? null;
    if (!token) {
      if (sessionCookie !== undefined) expireSessionCookies(c, [GLOBAL_SESSION_COOKIE_NAME]);
      throw new AuthzUnauthorizedError("未登录");
    }

    return await subjectAccessHttp.run(
      c,
      {
        clearCookiesOnInvalidSession: sessionCookie === undefined ? [] : [GLOBAL_SESSION_COOKIE_NAME],
      },
      async () => {
        const principal = await deps.resolveRoot(token).catch((error: unknown) => {
          if (error instanceof UserNotFoundError) return null;
          throw error;
        });
        if (principal === null) {
          if (sessionCookie !== undefined) expireSessionCookies(c, [GLOBAL_SESSION_COOKIE_NAME]);
          throw new AuthzUnauthorizedError("未登录");
        }
        const { user } = principal;
        c.set("adminActor", {
          userId: user.id,
          username: user.username,
          name: typeof user.name === "string" && user.name.trim() ? user.name.trim() : null,
          roles: user.roles,
          activeEmploymentRoles: user.activeEmploymentRoles,
          principalSessionId: principal.userSessionId,
        });
        await next();
        if (c.error !== undefined) throw c.error;
      },
    );
  }
  return { adminAuthenticationHandler };
}
