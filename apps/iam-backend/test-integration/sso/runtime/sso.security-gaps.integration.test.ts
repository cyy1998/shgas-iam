import { expect, test } from "bun:test";
import { ClientSsoProtocol, SubjectClaim } from "@iam/contracts-core";
import { waitForCondition } from "@iam/test-support/external-test-resources";
import { businessFixture, oidcFixture, useSsoRedis } from "../support/sso-testkit";

const redisHarness = useSsoRedis();

test("OIDC form_post confines the form to the registered origin and escapes response state", async () => {
  const f = await oidcFixture(redisHarness());
  await f.login();
  const response = await f.authorize({ response_mode: "form_post", state: 'quote"<>&' }, "POST");
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Pragma")).toBe("no-cache");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("Content-Security-Policy")?.split("; ")).toEqual([
    "default-src 'none'",
    expect.stringMatching(/^script-src 'sha256-[A-Za-z0-9+/]{43}='$/u),
    expect.stringMatching(/^style-src 'sha256-[A-Za-z0-9+/]{43}='$/u),
    "form-action https://rp.example",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ]);
  expect(response.headers.getSetCookie()).toEqual([]);
  const html = await response.text();
  expect(html).toContain('<form method="post" action="https://rp.example/callback">');
  expect(html).toContain('name="state" value="quote&quot;&lt;&gt;&amp;"');
});

test("expired browser continuations and Custom SSO Codes cannot deliver credentials", async () => {
  const ttl = 1;
  const [custom, oidc] = await Promise.all([
    businessFixture(redisHarness(), { codeTtlSeconds: ttl, continuationTtlSeconds: ttl }),
    oidcFixture(redisHarness(), { ttl: { code: ttl, continuation: ttl } }),
  ]);
  const redirectUrl = "https://app.example/callback";
  custom.setClient({
    ...custom.getClient(),
    ssoConfig: {
      protocol: ClientSsoProtocol.CustomSso,
      callbackEndpoints: ["https://app.example/callback"],
      validRedirectUrls: [redirectUrl],
      subjectClaims: [SubjectClaim.SubjectIdentifier],
    },
  });
  const authorizePath = `/sso/authorize?${new URLSearchParams({ client: "app", redirectUrl })}`;
  const [customStart, oidcStart] = await Promise.all([custom.app.request(authorizePath), oidc.authorize()]);
  expect(customStart.status).toBe(302);
  expect(oidcStart.status).toBe(302);
  const customSearch = new URL(customStart.headers.get("Location")!, "https://iam.example").search;
  const oidcSearch = new URL(oidcStart.headers.get("Location")!, "https://iam.example").search;
  const binding = customStart.headers.getSetCookie().find((cookie) => cookie.startsWith("custom_sso_continuation="));
  if (!binding) throw new Error("Expected a Custom SSO continuation Cookie");

  const [root] = await Promise.all([custom.login(), oidc.login()]);
  const headers = { Cookie: `global_session=${root}; ${binding.split(";")[0]}` };
  const [customGranted, authorized, guard] = await Promise.all([
    custom.app.request(authorizePath, { headers }),
    oidc.authorize(),
    custom.app.request(`/sso/login-guard${customSearch}`, { headers }),
  ]);
  expect(customGranted.status).toBe(302);
  expect(authorized.status).toBe(303);
  expect(guard.status).toBe(200);
  expect(guard.headers.getSetCookie()).toEqual([]);
  const callback = new URL(customGranted.headers.get("Location")!);
  const code = new URL(authorized.headers.get("Location")!).searchParams.get("code")!;
  expect(await oidc.oidcState.readCode(oidc.clientId, code)).toMatchObject({ issuer: oidc.issuer });

  await Bun.sleep(ttl * 1_000);
  const [resume, delivery, guardAfterExpiry] = await Promise.all([
    custom.app.request(`/sso/resume${customSearch}`, { headers }),
    custom.exchange(callback.searchParams.get("code")!),
    oidc.request(`/oidc/login-guard${oidcSearch}`),
  ]);
  expect(resume.status).toBe(400);
  expect(delivery.status).toBe(400);
  expect(guardAfterExpiry.status).toBe(400);
  for (const response of [resume, delivery, guardAfterExpiry]) {
    expect(response.headers.get("Location")).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
  }
  expect(await custom.codes.tokenInventory()).toEqual([]);
  expect(await oidc.oidcState.readCode(oidc.clientId, code)).toBeNull();
  const aged = await oidc.authorize({ max_age: "1" });
  expect(aged.status).toBe(302);
  expect(aged.headers.get("Location")).toMatch(/^\/portal\/login\?oidcReturn=[\w-]{43}$/u);
  const agedSilent = await oidc.authorize({ max_age: "1", prompt: "none" });
  expect(agedSilent.status).toBe(303);
  expect(new URL(agedSilent.headers.get("Location")!).searchParams.get("error")).toBe("login_required");
  const ordinary = await oidc.authorize();
  expect(new URL(ordinary.headers.get("Location") ?? "").searchParams.get("code")).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
});

async function pendingLogins(extra: { max_age?: string } = {}) {
  const custom = await businessFixture(redisHarness());
  const oidc = await oidcFixture(redisHarness());
  const query = new URLSearchParams({ client: "app", redirectUrl: "https://app.example/callback", ...extra });
  const first = await custom.request(`/sso/authorize?${query}`);
  const second = await oidc.authorize(extra);
  const customQuery = new URL(first.headers.get("location") ?? "", oidc.issuer).searchParams.toString();
  const oidcQuery = new URL(second.headers.get("location") ?? "", oidc.issuer).searchParams.toString();
  const binding = first.headers.getSetCookie()[0]?.split(";")[0];
  const headers = { Cookie: `global_session=${custom.root}; ${binding}` };
  await oidc.login();
  return [
    {
      own: customQuery,
      other: oidcQuery,
      state: custom.codes,
      success: 302,
      invalid: 422,
      request: (path: string) => custom.request(`/sso/${path}`, { headers }),
    },
    {
      own: oidcQuery,
      other: customQuery,
      state: oidc.oidcState,
      success: 303,
      invalid: 400,
      request: (path: string) => oidc.request(`/oidc/${path}`),
    },
  ];
}

test("both protocols reject mixed and repeated handles without consuming either login", async () => {
  for (const { own, other, request, success, invalid } of await pendingLogins()) {
    for (const action of ["login-guard", "resume"]) {
      for (const extra of [other, own]) {
        const rejected = await request(`${action}?${own}&${extra}`);
        expect(rejected.status).toBe(invalid);
        expect(rejected.headers.has("location")).toBe(false);
      }
    }
    const granted = await request(`resume?${own}`);
    expect(granted.status).toBe(success);
    expect(new URL(granted.headers.get("location") ?? "").searchParams.get("code")).toMatch(/^ac_[\w-]{43}$/u);
  }
});

test("a failed code insert leaves both protocols' login requests available for one retry", async () => {
  for (const { state, request, own, success } of await pendingLogins()) {
    const resume = () => request(`resume?${own}`);
    const pending = await state.snapshot();
    state.failQuery("authorization_code");
    const failure = await resume();
    expect(failure.status).toBe(503);
    expect(failure.headers.has("location")).toBe(false);
    expect(await state.snapshot()).toEqual(pending);
    expect((await resume()).status).toBe(success);
    expect((await resume()).status).toBe(400);
  }
});

test("both protocols require fresh login when max_age passes while resume waits for the continuation lock", async () => {
  const logins = await pendingLogins({ max_age: "1" });
  const { attempts } = await redisHarness().db.$client.begin(async (tx) => {
    await tx`select handle_digest from protocol_transient_state where kind in ('custom_sso_cont', 'oidc_cont') for update`;
    const attempts = Promise.all(logins.map(({ request, own }) => request(`resume?${own}`)));
    await waitForCondition(
      async () => {
        const [row] =
          await tx`select count(*)::int as waiting from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid))`;
        return row?.waiting === logins.length;
      },
      { timeoutMs: 2000, intervalMs: 5, description: "both resume requests blocked on continuation locks" },
    );
    await tx`select pg_sleep(1.05)`;
    return { attempts };
  });
  const results = (await attempts).map(({ status, headers }) => {
    const location = headers.get("location");
    if (!location) return { status };
    const params = new URL(location).searchParams;
    return { status, error: params.get("error"), hasCode: params.has("code") };
  });
  expect(results).toEqual([{ status: 400 }, { status: 303, error: "login_required", hasCode: false }]);

  const guards = await Promise.all(
    logins.map(async ({ request, own }) => (await request(`login-guard?${own}`)).json()),
  );
  expect(guards).toMatchObject([{ data: { decision: "login", reauth: true } }, { decision: "login", reauth: true }]);
});
