import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type ProxyOptions } from "vite";
import { normalizeApiPrefix } from "./src/constants/api-prefix.ts";

const browserEnvKeys = [
  "IAM_ADMIN_WEB_API_PREFIX",
  "IAM_ADMIN_WEB_APP_TITLE",
  "IAM_ADMIN_WEB_BRAND_NAME",
  "IAM_ADMIN_WEB_CLIENT_CODE",
  "IAM_ADMIN_WEB_PORTAL_USER_INFO_URL",
  "IAM_ADMIN_WEB_SSO_AUTHORIZE_URL",
  "IAM_ADMIN_WEB_SSO_LOGOUT_URL",
] as const;

const adminApi = { target: "http://localhost:30001", changeOrigin: true };
const ssoApi = { target: "http://localhost:30002", changeOrigin: true };
const apiRoutes = { "/sso": ssoApi, "/admin": adminApi, "/rpc": adminApi };

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, import.meta.dirname, [...browserEnvKeys, "PORT"]);
  const apiPrefix = normalizeApiPrefix(env.IAM_ADMIN_WEB_API_PREFIX);
  const appTitle = env.IAM_ADMIN_WEB_APP_TITLE?.trim();
  const prefixedProxy: Record<string, ProxyOptions> = {};
  if (apiPrefix) {
    for (const [path, options] of Object.entries(apiRoutes)) {
      prefixedProxy[`${apiPrefix}${path}`] = { ...options, rewrite: (url) => url.slice(apiPrefix.length) };
    }
  }

  return {
    base: "/iam-admin/",
    plugins: [
      react(),
      {
        name: "admin-app-title",
        transformIndexHtml(html: string) {
          if (!appTitle) return html;
          const title = appTitle.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
          return html.replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`);
        },
      },
    ],
    resolve: { alias: { "@admin": resolve(import.meta.dirname, "src") } },
    envPrefix: [],
    define: Object.fromEntries(
      browserEnvKeys.map((key) => [`import.meta.env.${key}`, JSON.stringify(env[key]) ?? "undefined"]),
    ),
    server: {
      port: Number(env.PORT || 8001),
      strictPort: true,
      proxy: { ...prefixedProxy, ...apiRoutes },
    },
    build: {
      rolldownOptions: {
        output: {
          entryFileNames: "assets/[name].[hash:8].js",
          chunkFileNames: "assets/[name].[hash:8].js",
          assetFileNames: "assets/[name].[hash:8][extname]",
        },
      },
    },
  };
});
