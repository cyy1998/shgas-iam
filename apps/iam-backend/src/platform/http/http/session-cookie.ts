import { setCookie } from "hono/cookie";

export const GLOBAL_SESSION_COOKIE_NAME = "global_session";

export function setGlobalSessionCookie(
  context: Parameters<typeof setCookie>[0],
  session: { token: string; remainingSeconds: number },
  secure?: boolean,
) {
  setCookie(context, GLOBAL_SESSION_COOKIE_NAME, session.token, {
    httpOnly: true,
    sameSite: "Lax",
    secure,
    maxAge: session.remainingSeconds,
    path: "/",
  });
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
