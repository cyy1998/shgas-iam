import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithOwnedTestResources, waitForCondition } from "@iam/test-support/external-test-resources";
import { z } from "zod";
import { loginPath, root, startIssuer } from "./issuer";

type PlanSpec = { name: string; variant: Record<string, string> };
const backchannelPlan = "oidcc-backchannel-rp-initiated-logout-certification-test-plan";
const plans: PlanSpec[] = [
  { name: "oidcc-config-certification-test-plan", variant: {} },
  {
    name: "oidcc-basic-certification-test-plan",
    variant: { server_metadata: "discovery", client_registration: "static_client" },
  },
  {
    name: "oidcc-rp-initiated-logout-certification-test-plan",
    variant: { client_registration: "static_client", response_type: "code" },
  },
  { name: backchannelPlan, variant: { client_registration: "static_client", response_type: "code" } },
];
const resultSchema = z.enum(["PASSED", "WARNING", "SKIPPED", "REVIEW", "FAILED", "INTERRUPTED"]);
const moduleSpec = z.object({ testModule: z.string(), variant: z.record(z.string(), z.string()).optional() });
const planSchema = z.object({ id: z.string(), modules: z.array(moduleSpec).min(1) });
const moduleInfo = z.object({ status: z.string(), result: z.string().nullish() });
type ModuleReport = z.infer<typeof moduleSpec> & { id: string; status: string; result: z.infer<typeof resultSchema> };
type PlanReport = PlanSpec & { id: string; modules: ModuleReport[]; counts: Record<ModuleReport["result"], number> };

const alias = "iam-oidc";
const port = z.coerce
  .number()
  .int()
  .min(1)
  .max(65535)
  .parse(process.env.OIDC_CONFORMANCE_PORT || "8443");
const callbackBase = `https://localhost.emobix.co.uk:${port}/test/a/${alias}`;
const backchannelClient = {
  client_id: "backchannel",
  client_secret: randomUUID(),
  backchannel_logout_uri: `${callbackBase}/backchannel_logout`,
  backchannel_logout_session_required: true,
};

const runId = `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID().slice(0, 8)}`;
const directory = join(root, "test-results/oidc-conformance", runId);

const suiteCertificate = join(directory, "nginx-selfsigned.crt");
const suiteTls = { ca: Bun.file(suiteCertificate), serverName: "localhost", rejectUnauthorized: true };

async function logoutTransport(uri: string, jwt: string) {
  if (uri !== backchannelClient.backchannel_logout_uri) throw new Error("Unexpected conformance callback");
  const url = new URL(uri);
  const host = url.host;
  url.hostname = "127.0.0.1";
  const response = await fetch(url, {
    method: "POST",
    headers: { Host: host, "Cache-Control": "no-store" },
    body: new URLSearchParams({ logout_token: jwt }),
    tls: suiteTls,
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  return response.status;
}

function browserConfig({ issuer, username, password }: Awaited<ReturnType<typeof startIssuer>>) {
  const auth = `${issuer}/auth*`;
  const logout = `${issuer}/session/end*`;
  const login = `${new URL(issuer).origin}${loginPath}*`;
  const checkPage = (text: string) => ["wait", "xpath", "//body", 10, text, "update-image-placeholder-optional"];
  const authorize = {
    match: auth,
    tasks: [
      {
        task: "Sign in",
        optional: true,
        match: login,
        commands: [
          checkPage("Sign in"),
          ["text", "name", "username", username],
          ["text", "name", "password", password],
          ["click", "id", "login"],
        ],
      },
      { task: "Verify callback", match: "*/test/*/callback*", commands: [["wait", "id", "submission_complete", 10]] },
    ],
  };
  const confirm = { task: "Confirm logout", match: logout, commands: [["click", "css", "button[name=logout]"]] };
  const success = {
    task: "Check logout",
    match: `${issuer}/session/end/success`,
    commands: [checkPage("Signed out|已退出登录")],
  };
  const redirectError = {
    task: "Check unregistered redirect",
    match: auth,
    commands: [checkPage("redirect_uri must match a registered URI")],
  };
  const invalidRedirect = { browser: [{ match: auth, tasks: [redirectError] }] };
  const logoutCase = (...tasks: (typeof success)[]) => ({
    browser: [authorize, { match: logout, tasks }],
  });
  const logoutError = (message: string) =>
    logoutCase({
      task: "Check rejected logout request",
      match: logout,
      commands: [checkPage(message)],
    });
  const invalidTarget = logoutError("post_logout_redirect_uri must exactly match a registered URI");
  const invalidHint = logoutError("Invalid id_token_hint");
  const confirmLogout = logoutCase(confirm, success);
  const override = {
    "oidcc-ensure-registered-redirect-uri": invalidRedirect,
    "oidcc-ensure-request-object-with-redirect-uri": invalidRedirect,
    "oidcc-rp-initiated-logout-bad-post-logout-redirect-uri": invalidTarget,
    "oidcc-rp-initiated-logout-query-added-to-post-logout-redirect-uri": invalidTarget,
    "oidcc-rp-initiated-logout-modified-id-token-hint": invalidHint,
    "oidcc-rp-initiated-logout-bad-id-token-hint": invalidHint,
    "oidcc-rp-initiated-logout-no-id-token-hint": logoutError("id_token_hint or client_id is required"),
    "oidcc-rp-initiated-logout-no-params": confirmLogout,
    "oidcc-rp-initiated-logout-only-state": confirmLogout,
    "oidcc-rp-initiated-logout-no-post-logout-redirect-uri": logoutCase(success),
  };
  return {
    browser: [
      authorize,
      { match: logout, tasks: [{ task: "Check logout redirect", match: "*/test/*/post_logout_redirect*" }] },
    ],
    override,
  };
}

async function compose(...args: string[]) {
  const child = Bun.spawn(
    [
      "docker",
      "compose",
      "--project-name",
      "iam-oidc-conformance",
      "-f",
      join(root, "e2e/conformance/docker-compose.conformance.yml"),
      ...args,
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  if ((await child.exited) !== 0) throw new Error(`Docker compose ${args.join(" ")} failed`);
}

async function api(path: string, post?: { params: Record<string, string>; body?: object }) {
  const url = new URL(`https://127.0.0.1:${port}/api/${path}`);
  if (post) url.search = new URLSearchParams(post.params).toString();
  const response = await fetch(url, {
    method: post ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(post?.body),
    tls: suiteTls,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`${path} HTTP ${response.status} ${(await response.text()).slice(0, 500)}`);
  return response;
}

async function runModule(plan: string, spec: z.infer<typeof moduleSpec>): Promise<ModuleReport> {
  const params = { plan, test: spec.testModule, ...(spec.variant ? { variant: JSON.stringify(spec.variant) } : {}) };
  const { id } = z.object({ id: z.string() }).parse(await (await api("runner", { params })).json());
  const deadline = Date.now() + 120000;
  console.log(`${spec.testModule} (${id})`);
  while (true) {
    const { status, result } = moduleInfo.parse(await (await api(`info/${id}`)).json());
    if (status === "FINISHED" || status === "INTERRUPTED" || Date.now() > deadline) {
      const outcome = status === "FINISHED" ? resultSchema.parse(result) : "INTERRUPTED";
      if (outcome === "INTERRUPTED" || outcome === "FAILED") {
        const path = join(directory, `${spec.testModule}-${id}.json`);
        await Bun.write(path, await api(`log/${id}`));
        console.error(`${spec.testModule} ${outcome}, log ${path}`);
      }
      return { ...spec, id, status, result: outcome };
    }
    await Bun.sleep(250);
  }
}

async function exportPlan({ id, name }: PlanReport) {
  const zip = await (await api(`plan/export/${id}`)).bytes();
  if (zip[0] !== 80 || zip[1] !== 75) throw new Error(`Invalid plan archive for ${id}`);
  await Bun.write(join(directory, `${name}.zip`), zip);
}

async function runPlans(config: object) {
  const reports: PlanReport[] = [];
  for (const plan of plans) {
    const params = { planName: plan.name, variant: JSON.stringify(plan.variant) };
    const body = plan.name === backchannelPlan ? { ...config, client: backchannelClient } : config;
    const { id, modules } = planSchema.parse(await (await api("plan", { params, body })).json());
    const report: PlanReport = {
      ...plan,
      id,
      modules: [],
      counts: { PASSED: 0, WARNING: 0, SKIPPED: 0, REVIEW: 0, FAILED: 0, INTERRUPTED: 0 },
    };
    reports.push(report);
    try {
      for (const spec of modules) {
        const item = await runModule(id, spec);
        report.modules.push(item);
        report.counts[item.result]++;
        if (item.result === "FAILED" || item.result === "INTERRUPTED")
          throw new Error(`${spec.testModule} ${item.result}`);
      }
    } finally {
      console.log(plan.name, JSON.stringify(report.counts));
      await Bun.write(join(directory, "report.json"), JSON.stringify({ runId, plans: reports }, null, 2));
      await exportPlan(report);
    }
  }
}

await runWithOwnedTestResources(async (life) => {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  console.log(`Conformance reports ${directory}`);
  const dir = await mkdtemp(join(tmpdir(), "iam-oidc-"));
  life.registerCleanup(() => rm(dir, { recursive: true, force: true }));
  const hostname = "iam.conformance.local";
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  await Bun.$`openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=${hostname} -addext subjectAltName=DNS:${hostname} -keyout ${key} -out ${cert}`.quiet();
  const clients = Object.fromEntries(
    ["client", "client2", "client_secret_post"].map((client_id) => [
      client_id,
      { client_id, client_secret: randomUUID() },
    ]),
  );
  const iam = await startIssuer(life, {
    clients: [...Object.values(clients), backchannelClient],
    logoutTransport,
    pkceRequired: false,
    redirectUri: `${callbackBase}/callback`,
    postLogoutRedirectUri: `${callbackBase}/post_logout_redirect`,
    tls: { hostname, key: Bun.file(key), cert: Bun.file(cert) },
  });
  life.registerCleanup(() => compose("down", "-v", "--remove-orphans"));
  await compose("up", "-d", "--remove-orphans");
  await compose("cp", "nginx:/etc/ssl/certs/nginx-selfsigned.crt", suiteCertificate);
  await waitForCondition(
    async () => {
      try {
        await (await api("server")).json();
        return true;
      } catch {
        return false;
      }
    },
    { timeoutMs: 120000, intervalMs: 1000, description: "OpenID Conformance Suite API" },
  );
  await runPlans({
    alias,
    description: "IAM OIDC",
    server: { discoveryUrl: `${iam.issuer}/.well-known/openid-configuration` },
    ...clients,
    ...browserConfig(iam),
  });
});
