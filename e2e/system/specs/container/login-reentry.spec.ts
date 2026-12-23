import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { createPkceS256Pair, receiveOidcAuthorizationCallback } from "../../src/journeys/oidc-rp.ts";
import { test } from "../../src/runtime/e2e-test.ts";

for (const protocol of ["oidc", "sso"] as const) {
  test(`${protocol} resumes once when the login page reloads at the optional phone prompt`, async ({
    page,
    runtime,
  }) => {
    const { origin, references } = runtime;
    const state = randomUUID();
    const redirectUrl = `${origin}/e2e/custom-sso/callback`;
    const authorization = new URL(protocol === "oidc" ? "/oidc/auth" : "/sso/authorize", origin);
    authorization.search = new URLSearchParams(
      protocol === "oidc"
        ? {
            client_id: references.oidcClientCode,
            redirect_uri: references.oidcRedirectUri,
            response_type: "code",
            scope: "openid profile",
            code_challenge: createPkceS256Pair().challenge,
            code_challenge_method: "S256",
            nonce: randomUUID(),
            state,
          }
        : { client: `${references.customSsoClientCode}-dual`, redirectUrl, state },
    ).toString();
    await page.goto(authorization.href);
    await page.getByLabel("工号 / 账号").fill(references.adminUsername);
    await page.getByPlaceholder("请输入登录密码").fill(runtime.adminPassword);
    await page.getByRole("button", { name: "安全登录" }).click();
    await expect(page.getByRole("button", { name: "跳过", exact: true })).toBeVisible();

    const { search } = new URL(page.url());
    const requests: string[] = [];
    page.on("request", (request) => {
      const { pathname, search } = new URL(request.url());
      if (pathname.endsWith("/login-guard") || pathname.endsWith("/resume") || pathname.endsWith("/account/mobile")) {
        requests.push(pathname + search);
      }
    });
    await page.reload({ waitUntil: "commit" });
    if (protocol === "oidc") {
      await expect(page).toHaveURL((url) => url.searchParams.has("code"));
      receiveOidcAuthorizationCallback(page.url(), { redirectUri: references.oidcRedirectUri, state });
    } else {
      await expect(page).toHaveURL(`${redirectUrl}?state=${state}`);
    }
    expect(requests).toEqual([`/${protocol}/login-guard${search}`, `/${protocol}/resume${search}`]);
  });
}
