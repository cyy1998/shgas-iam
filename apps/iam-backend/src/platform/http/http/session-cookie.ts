import { setCookie } from "hono/cookie";

export const GLOBAL_SESSION_COOKIE_NAME = "global_session";

export function buildGlobalSessionCookieOptions(maxAge: number, secure?: boolean) {
  return { httpOnly: true, sameSite: "Lax" as const, secure, maxAge, path: "/" };
}

export function expireSessionCookies(
  context: Parameters<typeof setCookie>[0],
  cookieNames: readonly string[],
  options?: { secure?: boolean },
) {
  for (const cookieName of cookieNames) {
    setCookie(context, cookieName, "", {
      expires: new Date(0),
      maxAge: 0,
      httpOnly: true,
      sameSite: "Lax",
      secure: options?.secure,
      path: "/",
    });
  }
}
