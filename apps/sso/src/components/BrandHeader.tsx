import logo from "@sso/assets/logo-colorful-text-white.png";
import { BRAND_NAME, BRAND_SUBTITLE } from "@sso/constants/config";

export function BrandHeader() {
  return (
    <div className="brand-top">
      <img src={logo} alt={BRAND_NAME} />
      <span>{BRAND_SUBTITLE}</span>
    </div>
  );
}
