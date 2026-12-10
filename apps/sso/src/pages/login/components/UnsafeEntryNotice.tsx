import { SafetyCertificateOutlined } from "@ant-design/icons";
import { BrandHeader } from "@sso/components/BrandHeader";
import { APP_TITLE, UNSAFE_ENTRY_TIPS_BY_ORIGIN } from "@sso/constants/config";

export function UnsafeEntryNotice() {
  const tips = typeof window === "undefined" ? undefined : UNSAFE_ENTRY_TIPS_BY_ORIGIN[window.location.origin];

  return (
    <div className="login-page">
      <div className="login-shell">
        <section className="brand-panel" aria-label={APP_TITLE}>
          <BrandHeader />
          <div className="brand-copy">
            <div className="brand-kicker">Unified Access</div>
            <h1>{APP_TITLE}</h1>
            <p>面向业务系统的安全访问入口</p>
          </div>
        </section>

        <div className="tip-card">
          <div className="tip-icon">
            <SafetyCertificateOutlined />
          </div>
          <div className="tip-title">登录地址校验未通过</div>
          <div className="tip-desc">您使用的登录地址存在安全风险，请在浏览器中重新输入应用系统地址进行登录。</div>
          {tips?.length ? (
            <>
              <div className="tip-link-label">例如</div>
              <div className="tip-link">
                {tips.map(({ label, url }) => (
                  <div key={JSON.stringify([label, url])}>
                    <a href={url}>{label}</a>
                  </div>
                ))}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
