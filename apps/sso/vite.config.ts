import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin, type PreviewServer, type ProxyOptions, type ViteDevServer } from "vite";
import { normalizeApiPrefix, portalBase } from "./src/constants/paths.ts";

const publicEnvKeys = [
  "IAM_SSO_WEB_API_PREFIX",
  "IAM_SSO_WEB_APP_TITLE",
  "IAM_SSO_WEB_BRAND_NAME",
  "IAM_SSO_WEB_BRAND_SUBTITLE",
  "IAM_SSO_WEB_CLIENT_CODE",
  "IAM_SSO_WEB_SSO_AUTHORIZE_URL",
  "IAM_SSO_WEB_CAP_SITE_KEY",
  "IAM_SSO_WEB_CAP_ENDPOINT",
  "IAM_SSO_WEB_CAP_WASM_URL",
  "IAM_SSO_WEB_CAP_PAKO_URL",
  "IAM_SSO_WEB_CAP_TIMEOUT_MS",
  "IAM_SSO_WEB_LOGIN_CREDENTIAL_KID",
  "IAM_SSO_WEB_LOGIN_CREDENTIAL_PUBLIC_KEY",
  "IAM_SSO_WEB_UNSAFE_ENTRY_TIPS_JSON",
  "IAM_SSO_WEB_WELL_KNOWN_URL",
];

const authApi = { target: "http://localhost:30000", changeOrigin: true };
const ssoApi = { target: "http://localhost:30002", changeOrigin: true };
const integrationApi = { target: "http://localhost:30005", changeOrigin: true };
const apiRoutes = { "/auth": authApi, "/sso": ssoApi, "/delegations": integrationApi };

function registerPortalBaseRedirect(server: ViteDevServer | PreviewServer) {
  server.middlewares.use((request, response, next) => {
    if (request.url?.split("?", 1)[0] !== portalBase) return next();
    response.writeHead(301, { Location: `${portalBase}/` });
    response.end();
  });
}

const redirectPortalBase: Plugin = {
  name: "sso-portal-redirect",
  configureServer: registerPortalBaseRedirect,
  configurePreviewServer: registerPortalBaseRedirect,
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, import.meta.dirname, ["IAM_SSO_WEB_", "PORT"]);
  const apiPrefix = normalizeApiPrefix(env.IAM_SSO_WEB_API_PREFIX);
  const appTitle = env.IAM_SSO_WEB_APP_TITLE?.trim();
  const prefixedProxy: Record<string, ProxyOptions> = {};
  if (apiPrefix) {
    for (const [path, options] of Object.entries(apiRoutes)) {
      prefixedProxy[`${apiPrefix}${path}`] = { ...options, rewrite: (url) => url.slice(apiPrefix.length) };
    }
  }

  return {
    base: `${portalBase}/`,
    plugins: [
      redirectPortalBase,
      react(),
      {
        name: "sso-app-title",
        transformIndexHtml(html: string) {
          if (!appTitle) return html;
          const title = appTitle.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
          return html.replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`);
        },
      },
    ],
    resolve: {
      alias: { "@sso": resolve(import.meta.dirname, "src") },
    },
    envPrefix: [],
    define: Object.fromEntries(
      publicEnvKeys.map((key) => [`import.meta.env.${key}`, JSON.stringify(env[key]) ?? "undefined"]),
    ),
    server: {
      port: Number(env.PORT) || 8000,
      proxy: {
        ...prefixedProxy,
        "/sso/thirdparty/": authApi,
        "^/sso/third-party/wx/?(?:\\?|$)": authApi,
        "/sso/wechat-qr/mobile/": authApi,
        ...apiRoutes,
        "/oidc": ssoApi,
      },
    },
  };
});
