import { UserNotFoundError } from "@backend/directory/domain/user";
import type { createSubjectAccessOperations, SubjectAccessOperation } from "@backend/identity/subject-access";
import { createSubjectAccessHttpAdapter } from "@backend/platform/http/http/subject-access";
import { AuthzForbiddenError, AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import type { UserService } from "@backend/surfaces/admin/services/user/user.service";
import type { Context, Next } from "hono";
import { getCookie, setCookie } from "hono/cookie";

const GLOBAL_SESSION_COOKIE = "global_session";
const subjectAccessHttp = createSubjectAccessHttpAdapter();

function clearGlobalSessionCookies(c: Context) {
  setCookie(c, GLOBAL_SESSION_COOKIE, "", {
    expires: new Date(0),
    maxAge: 0,
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
  });
}

export type AdminAuthenticationHandlers = ReturnType<typeof createAdminRootAuthenticationHandlers>;

export interface CreateAdminRootAuthenticationHandlersDeps {
  subjectAccess: Pick<ReturnType<typeof createSubjectAccessOperations>, "run">;
  userService: Pick<UserService, "getUserDetailForPermittedAdmin">;
  config: { allowedClientCodes: string[] };
  resolveRoot: (
    token: string,
    operation: SubjectAccessOperation,
  ) => Promise<{
    userSessionId: string;
    subjectIdentifier: string;
    subjectContext: unknown;
  } | null>;
}

export function createAdminRootAuthenticationHandlers(deps: CreateAdminRootAuthenticationHandlersDeps) {
  async function adminAuthenticationHandler(c: Context, next: Next) {
    const clientCode = c.req.header("Client");
    if (!clientCode || !deps.config.allowedClientCodes.includes(clientCode))
      throw new AuthzForbiddenError("无管理端访问权限");

    const sessionCookie = getCookie(c, GLOBAL_SESSION_COOKIE);
    const token = sessionCookie ?? c.req.header("Authorization") ?? null;
    if (!token) {
      if (sessionCookie !== undefined) clearGlobalSessionCookies(c);
      throw new AuthzUnauthorizedError("未登录");
    }

    return await subjectAccessHttp.run(
      c,
      {
        clearCookiesOnInvalidSession: sessionCookie === undefined ? [] : [GLOBAL_SESSION_COOKIE],
      },
      async () =>
        await deps.subjectAccess.run(async (operation) => {
          const principal = await deps.resolveRoot(token, operation);
          if (principal === null) {
            if (sessionCookie !== undefined) clearGlobalSessionCookies(c);
            throw new AuthzUnauthorizedError("未登录");
          }
          await operation.acquireForSession({
            subjectIdentifier: principal.subjectIdentifier,
            subjectContext: principal.subjectContext,
            principalSessionId: principal.userSessionId,
          });
          const user = await deps.userService
            .getUserDetailForPermittedAdmin(operation, principal.subjectIdentifier)
            .catch((error: unknown) => {
              if (error instanceof UserNotFoundError) {
                if (sessionCookie !== undefined) clearGlobalSessionCookies(c);
                throw new AuthzUnauthorizedError("未登录");
              }
              throw error;
            });
          c.set("userId", user.id);
          c.set("username", user.username);
          c.set("userDetailDto", user);
          c.set("principalSessionId", principal.userSessionId);
          await next();
          if (c.error !== undefined) throw c.error;
        }),
    );
  }
  return { adminAuthenticationHandler };
}
