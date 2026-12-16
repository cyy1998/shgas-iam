import { createHash } from "node:crypto";

export type OidcPageLocale = "zh-CN" | "en";

function supportedLocale(tag: string): OidcPageLocale | undefined {
  const language = tag.toLowerCase();
  if (/^zh(?:[-_]|$)/u.test(language)) return "zh-CN";
  if (/^en(?:[-_]|$)/u.test(language)) return "en";
}

export function resolveSupportedUiLocale(uiLocales?: string | null): OidcPageLocale | undefined {
  for (const tag of uiLocales?.split(/\s+/u) ?? []) {
    const locale = supportedLocale(tag);
    if (locale) return locale;
  }
}

export function parseAcceptQuality(parameters: readonly string[]) {
  for (const parameter of parameters) {
    const match = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/iu.exec(parameter.trim());
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return 1;
}

export function resolveOidcLocale(uiLocales?: string | null, acceptLanguage?: string | null): OidcPageLocale {
  const explicit = resolveSupportedUiLocale(uiLocales);
  if (explicit) return explicit;
  let preferred: OidcPageLocale = "zh-CN";
  let highest = 0;
  for (const range of acceptLanguage?.split(",") ?? []) {
    const [tag = "", ...parameters] = range.split(";");
    const locale = supportedLocale(tag.trim());
    const quality = parseAcceptQuality(parameters);
    if (locale && quality > highest) {
      preferred = locale;
      highest = quality;
    }
  }
  return preferred;
}

const OIDC_PAGE_STYLE = `
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:20px;background:#f5f7fa;color:#102033;font:16px/1.65 system-ui,"PingFang SC","Microsoft YaHei",sans-serif}
main{width:min(100%,460px);min-width:0;padding:clamp(24px,6vw,40px);border:1px solid #d9e3ee;border-radius:16px;background:#fff;box-shadow:0 8px 32px #1020330d;overflow-wrap:anywhere}
.brand{display:flex;align-items:center;gap:10px;font-weight:650;font-size:14px;color:#34506e}
.brand::before{content:"";width:22px;height:26px;background:#1677ff;clip-path:polygon(50% 0,100% 16%,100% 58%,82% 84%,50% 100%,18% 84%,0 58%,0 16%,50% 0,50% 23%,23% 32%,23% 55%,33% 69%,50% 79%,67% 69%,77% 55%,77% 32%,50% 23%)}
h1{margin:24px 0 0;font-size:24px;line-height:1.4}
p{margin:12px 0 0;color:#42566e}
code{display:inline-block;margin-top:16px;padding:4px 10px;border-radius:6px;background:#fff1f0;color:#972723;font-size:14px}
button{display:block;width:100%;margin-top:24px;padding:11px 16px;border:1px solid transparent;border-radius:8px;background:#1677ff;color:white;font:inherit;font-size:19px;font-weight:700;cursor:pointer}
button:hover{background:#0958d9}
button+button{margin-top:12px;border-color:#a6b9cf;background:white;color:#24405e}
button+button:hover{background:#edf5ff}
button:focus-visible{outline:3px solid #103f8c;outline-offset:3px}
`;
const FORM_POST_SCRIPT = "document.forms[0].submit()";
const OIDC_PAGE_STYLE_HASH = createHash("sha256").update(OIDC_PAGE_STYLE).digest("base64");
const FORM_POST_SCRIPT_HASH = createHash("sha256").update(FORM_POST_SCRIPT).digest("base64");

export function oidcPageCsp() {
  return `default-src 'none'; style-src 'sha256-${OIDC_PAGE_STYLE_HASH}'; base-uri 'none'; frame-ancestors 'none'`;
}

export function oidcLogoutConfirmCsp(formAction: string) {
  return `default-src 'none'; style-src 'sha256-${OIDC_PAGE_STYLE_HASH}'; form-action 'self' ${formAction}; base-uri 'none'; frame-ancestors 'none'`;
}

export function oidcFormPostCsp(formActionSource: string) {
  return `default-src 'none'; script-src 'sha256-${FORM_POST_SCRIPT_HASH}'; style-src 'sha256-${OIDC_PAGE_STYLE_HASH}'; form-action ${formActionSource}; base-uri 'none'; frame-ancestors 'none'`;
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function page(locale: OidcPageLocale, title: string, content: string) {
  const brand = locale === "zh-CN" ? "IAM 统一身份认证" : "IAM Single Sign-On";
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${OIDC_PAGE_STYLE}</style></head>
<body><main><div class="brand">${brand}</div><h1>${title}</h1>${content}</main></body></html>`;
}

export function renderOidcErrorPage({
  locale,
  errorCode,
  description,
}: {
  locale: OidcPageLocale;
  errorCode: string;
  description: string;
}) {
  const title = locale === "zh-CN" ? "身份认证请求失败" : "Authentication request failed";
  const label = locale === "zh-CN" ? "错误码：" : "Error code: ";
  return page(locale, title, `<p>${escapeHtml(description)}</p><code>${label}${escapeHtml(errorCode)}</code>`);
}

export function renderOidcLogoutConfirmPage({
  locale,
  clientName,
  xsrf,
}: {
  locale: OidcPageLocale;
  clientName: string | null;
  xsrf: string;
}) {
  const zh = locale === "zh-CN";
  const prompt = zh
    ? clientName === null
      ? "确认要退出统一身份认证登录状态吗？"
      : `${escapeHtml(clientName)} 请求退出您的统一身份认证登录状态，是否确认退出？`
    : clientName === null
      ? "Do you want to sign out of IAM?"
      : `${escapeHtml(clientName)} requested to sign you out of IAM. Do you want to sign out?`;
  return page(
    locale,
    zh ? "退出登录" : "Sign out",
    `<p>${prompt}</p>
<form id="op.logoutForm" method="post" action="/oidc/session/end/confirm">
<input type="hidden" name="xsrf" value="${escapeHtml(xsrf)}">
<button type="submit" name="logout" value="yes">${zh ? "确认退出" : "Yes, sign me out"}</button>
<button type="submit">${zh ? "保持登录" : "No, stay signed in"}</button></form>`,
  );
}

export function renderOidcLogoutSuccessPage(locale: OidcPageLocale) {
  return locale === "zh-CN"
    ? page(locale, "已退出登录", "<p>您已安全退出统一身份认证，可以关闭此页面。</p>")
    : page(locale, "Signed out", "<p>You have signed out of IAM. You may close this window.</p>");
}

export function renderOidcLogoutCancelledPage(locale: OidcPageLocale) {
  return locale === "zh-CN"
    ? page(locale, "已取消退出", "<p>您仍保持统一身份认证登录状态，可以关闭此页面。</p>")
    : page(locale, "Sign out cancelled", "<p>You are still signed in to IAM. You may close this window.</p>");
}

export function renderOidcFormPostPage({
  locale,
  redirectUri,
  parameters,
}: {
  locale: OidcPageLocale;
  redirectUri: string;
  parameters: Record<string, string>;
}) {
  const fields = Object.entries(parameters)
    .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
    .join("");
  const zh = locale === "zh-CN";
  return page(
    locale,
    zh ? "正在返回应用…" : "Returning to application...",
    `<form method="post" action="${escapeHtml(redirectUri)}">${fields}<noscript><button type="submit">${zh ? "继续" : "Continue"}</button></noscript></form><script>${FORM_POST_SCRIPT}</script>`,
  );
}
