import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  oidcFormPostCsp,
  oidcLogoutConfirmCsp,
  oidcPageCsp,
  renderOidcErrorPage,
  renderOidcFormPostPage,
  renderOidcLogoutCancelledPage,
  renderOidcLogoutConfirmPage,
  renderOidcLogoutSuccessPage,
  resolveOidcLocale,
} from "../oidc-pages";

test.each([
  [undefined, undefined, "zh-CN"],
  [null, "fr, *", "zh-CN"],
  ["fr EN-gb zh-CN", "zh", "en"],
  ["  ZH-hant  en", "en", "zh-CN"],
  ["de ja", "fr, zh;q=0.4, en-US;q=0.9", "en"],
  ["", "en;q=0.5, ZH-tw;q=0.6", "zh-CN"],
  [null, "en;q=0, zh;q=0", "zh-CN"],
  [null, "zh;q=0, en;q=0.1", "en"],
  [null, "en;q=0.5, zh;q=0.5", "en"],
  [null, "zh;q=0.8, EN", "en"],
  ["ent enm enterprise", "zh-CN", "zh-CN"],
  ["zho", "en_US", "en"],
  ["zh_Hant en", "en", "zh-CN"],
  [null, "ent;q=1.0, zho;q=0.9, en;q=0.5", "en"],
] as const)("OIDC locale for ui_locales %j and Accept-Language %j is %s", (locales, header, expected) => {
  expect(resolveOidcLocale(locales, header)).toBe(expected);
});

function hash(content: string) {
  return createHash("sha256").update(content).digest("base64");
}

for (const locale of ["zh-CN", "en"] as const) {
  test(`OIDC pages use ${locale} and authorize only their exact inline content`, () => {
    const zh = locale === "zh-CN";
    const error = renderOidcErrorPage({ locale, errorCode: "<error>", description: '"<&>' });
    const confirm = renderOidcLogoutConfirmPage({ locale, clientName: "R&D <app>", xsrf: 'a"b' });
    const success = renderOidcLogoutSuccessPage(locale);
    const cancelled = renderOidcLogoutCancelledPage(locale);
    const origin = "https://rp.example";
    const post = renderOidcFormPostPage({
      locale,
      redirectUri: `${origin}/cb?a=1&b=2`,
      parameters: { 'a"b': '<script>&"' },
    });
    for (const [html, title, policy] of [
      [error, zh ? "身份认证请求失败" : "Authentication request failed", oidcPageCsp()],
      [confirm, zh ? "退出登录" : "Sign out", oidcLogoutConfirmCsp(origin)],
      [success, zh ? "已退出登录" : "Signed out", oidcPageCsp()],
      [cancelled, zh ? "已取消退出" : "Sign out cancelled", oidcPageCsp()],
      [post, zh ? "正在返回应用…" : "Returning to application...", oidcFormPostCsp(origin)],
    ] as const) {
      expect(html).toContain(`<html lang="${locale}">`);
      expect(html).toContain('<meta name="viewport" content="width=device-width,initial-scale=1">');
      expect(html).toContain(`<title>${title}</title>`);
      expect(html).toContain(`<h1>${title}</h1>`);
      const style = /<style>(.+?)<\/style>/su.exec(html)?.[1];
      if (!style) throw new Error("Missing page style");
      const directives = ["default-src 'none'"];
      if (html === post) {
        const script = /<script>(.+?)<\/script>/su.exec(html)?.[1];
        if (!script) throw new Error("Missing auto-submit script");
        expect(script).toBe("document.forms[0].submit()");
        directives.push(`script-src 'sha256-${hash(script)}'`);
      } else {
        expect(html).not.toContain("<script>");
      }
      directives.push(`style-src 'sha256-${hash(style)}'`);
      if (html === confirm) directives.push(`form-action 'self' ${origin}`);
      if (html === post) directives.push(`form-action ${origin}`);
      directives.push("base-uri 'none'", "frame-ancestors 'none'");
      expect(policy).toBe(directives.join("; "));
      expect(policy).not.toContain("unsafe-inline");
    }
    expect(error).toContain(zh ? "错误码：&lt;error&gt;" : "Error code: &lt;error&gt;");
    expect(error).toContain("<p>&quot;&lt;&amp;&gt;</p>");
    expect(confirm).toContain("R&amp;D &lt;app&gt;");
    expect(confirm).toContain('<input type="hidden" name="xsrf" value="a&quot;b">');
    expect(confirm).toContain(`name="logout" value="yes">${zh ? "确认退出" : "Yes, sign me out"}</button>`);
    expect(confirm).toContain(`<button type="submit">${zh ? "保持登录" : "No, stay signed in"}</button>`);
    expect(success).toContain(zh ? "您已安全退出统一身份认证" : "You have signed out of IAM.");
    expect(cancelled).toContain(zh ? "您仍保持统一身份认证登录状态" : "You are still signed in to IAM.");
    expect(post).toContain('<form method="post" action="https://rp.example/cb?a=1&amp;b=2">');
    expect(post).toContain('name="a&quot;b" value="&lt;script&gt;&amp;&quot;"');
    expect(post).toContain(`<noscript><button type="submit">${zh ? "继续" : "Continue"}</button></noscript>`);
  });
}
