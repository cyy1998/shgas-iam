import { expect, test } from "bun:test";
import { Hono } from "hono";
import { setCookie } from "hono/cookie";
import { buildGlobalSessionCookieOptions, expireSessionCookies, GLOBAL_SESSION_COOKIE_NAME } from "../session-cookie";

test.each([undefined, false, true])("sets the global session cookie with secure=%s", async (secure) => {
  const app = new Hono();
  app.get("/", (c) => {
    setCookie(c, GLOBAL_SESSION_COOKIE_NAME, "root", buildGlobalSessionCookieOptions(90, secure));
    return c.text("ready");
  });

  const response = await app.request("/");
  const [cookie] = response.headers.getSetCookie();
  expect(cookie?.split("; ")).toEqual([
    "global_session=root",
    "Max-Age=90",
    "Path=/",
    "HttpOnly",
    ...(secure ? ["Secure"] : []),
    "SameSite=Lax",
  ]);
});

test.each([undefined, false, true])("expires only the named session cookie with secure=%s", async (secure) => {
  const app = new Hono();
  app.get("/", (c) => {
    expireSessionCookies(c, ["local_gateway_session"], { secure });
    return c.text("done");
  });
  const response = await app.request("/", {
    headers: { Cookie: "global_session=root; local_gateway_session=local" },
  });
  const cookies = response.headers.getSetCookie();
  expect(cookies).toHaveLength(1);
  expect(cookies[0]?.split("; ")).toEqual([
    "local_gateway_session=",
    "Max-Age=0",
    "Path=/",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    "HttpOnly",
    ...(secure ? ["Secure"] : []),
    "SameSite=Lax",
  ]);
});
