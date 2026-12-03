import { expect, test } from "bun:test";
import { iamGatewayManifest, publishGateway } from "../runtime/gateway-sync";

const adminUrl = "http://apisix:9180/apisix/admin";
const upstreamHosts: Record<string, string> = {
  [`${adminUrl}/upstreams/iam.sso-api-internal.e2e`]: "sso-api-internal.e2e.internal",
  [`${adminUrl}/upstreams/iam.sso-api-external.e2e`]: "sso-api-external.e2e.internal",
};

function readAppliedUpstream(url: string) {
  const host = upstreamHosts[url];
  return host
    ? Response.json({ value: { pass_host: "rewrite", upstream_host: host } })
    : new Response(null, { status: 404 });
}

test("publishes the E2E topology with RP terminals routed to e2e-stubs and verifies APISIX", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const result = await publishGateway(
    {
      yaml: "upstreams:\n  - key: sso-api-internal\n  - key: sso-api-external\nroutes:\n  - key: sso-frontend\n    plugins: {}\n",
      variables: { IAM_SSO_INTERNAL_HOST: "internal.test:1234", IAM_SSO_EXTERNAL_HOST: "external.test:1234" },
      clientSecret: "synthetic-client-key",
      gatewayOrigin: "http://gateway-api:30004",
      adminUrl,
      adminKey: "synthetic-admin-key",
    },
    async (input, init) => {
      requests.push({ url: input, init });
      return init?.method === "POST"
        ? Response.json({ code: 200, data: { outcome: "applied", written: true } })
        : readAppliedUpstream(input);
    },
  );
  expect(result.gatewayHostRewrite).toEqual({
    verified: true,
    upstreams: [
      { upstream: "iam.sso-api-internal.e2e", host: "sso-api-internal.e2e.internal" },
      { upstream: "iam.sso-api-external.e2e", host: "sso-api-external.e2e.internal" },
    ],
  });
  expect(requests.map(({ url }) => url)).toEqual([
    "http://gateway-api:30004/apply",
    `${adminUrl}/upstreams/iam.sso-api-internal.e2e`,
    `${adminUrl}/upstreams/iam.sso-api-external.e2e`,
  ]);
  expect(requests[0]?.init?.headers).toEqual({ "content-type": "application/json", apikey: "synthetic-client-key" });
  const body = JSON.parse(String(requests[0]?.init?.body));
  expect(body).toMatchObject({
    scope: "e2e:iam",
    prune: true,
    variables: {
      IAM_SSO_INTERNAL_HOST: "internal.test:1234",
      E2E_STUBS_UPSTREAM_HOST: "e2e-stubs",
      E2E_STUBS_UPSTREAM_PORT: "8080",
    },
  });
  expect(Bun.YAML.parse(body.yaml)).toMatchObject({
    upstreams: [
      { key: "sso-api-internal", pass_host: "rewrite", upstream_host: "sso-api-internal.e2e.internal" },
      { key: "sso-api-external", pass_host: "rewrite", upstream_host: "sso-api-external.e2e.internal" },
      {
        key: "e2e-stubs",
        type: "roundrobin",
        nodes: { "${E2E_STUBS_UPSTREAM_HOST}:${E2E_STUBS_UPSTREAM_PORT}": 1 },
      },
    ],
    routes: expect.arrayContaining([
      expect.objectContaining({
        key: "e2e-rp-internal",
        upstream: "e2e-stubs",
        plugins: expect.objectContaining({ "proxy-rewrite": { uri: "/portal/e2e-rp.html" } }),
      }),
      expect.objectContaining({
        key: "e2e-rp-external",
        upstream: "e2e-stubs",
        plugins: expect.objectContaining({ "proxy-rewrite": { uri: "/portal/e2e-rp.html" } }),
      }),
    ]),
  });
  expect(JSON.stringify(result)).not.toMatch(/synthetic-/);
});

test("publishes the development routes without OpenTelemetry and supplies mobile TLS through Gateway variables", async () => {
  let publication: { yaml: string; variables: Record<string, string> } | undefined;
  const developmentVariables = await Bun.file(new URL("iam.dev.variables.example.json", iamGatewayManifest)).json();
  await publishGateway(
    {
      yaml: await Bun.file(iamGatewayManifest).text(),
      variables: {
        ...developmentVariables,
        IAM_SSO_INTERNAL_HOST: "internal.iam.localhost:1234",
        IAM_SSO_EXTERNAL_HOST: "external.iam.localhost:1234",
      },
      wecomMobile: { authority: "external.iam.localhost:4321", cert: "fixture-cert", privateKey: "fixture-key" },
      clientSecret: "synthetic-client-key",
      gatewayOrigin: "http://gateway-api:30004",
      adminUrl,
      adminKey: "synthetic-admin-key",
    },
    async (input, init) => {
      if (init?.method !== "POST") {
        return readAppliedUpstream(input);
      }
      publication = JSON.parse(String(init.body));
      return Response.json({ code: 200, data: { outcome: "applied" } });
    },
  );

  if (!publication) throw new Error("Gateway publication was not requested");
  expect(publication.variables).toMatchObject({
    IAM_WECHAT_MOBILE_HOST: "external.iam.localhost:4321",
    IAM_E2E_WECHAT_QR_TLS_CERT: "fixture-cert",
    IAM_E2E_WECHAT_QR_TLS_PRIVATE_KEY: "fixture-key",
  });
  expect(publication.yaml).not.toContain("fixture-key");
  expect(publication.yaml).not.toContain("opentelemetry");
  expect(Bun.YAML.parse(publication.yaml)).toMatchObject({
    service: {
      plugin_configs: [{ key: "api", plugins: { "request-id": { header_name: "X-Request-Id" } } }],
    },
    ssls: [
      {
        key: "wecom-mobile",
        private_key: `\${IAM_E2E_WECHAT_QR_TLS_PRIVATE_KEY}`,
        snis: ["external.iam.localhost"],
      },
    ],
    routes: expect.arrayContaining([
      expect.objectContaining({
        key: "wecom-mobile",
        upstream: "auth-api-external",
        vars: [
          ["http_host", "==", "${IAM_WECHAT_MOBILE_HOST}"],
          ["scheme", "==", "https"],
        ],
        plugin_config: "api",
      }),
    ]),
  });
});
