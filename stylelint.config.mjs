export default {
  ignoreFiles: [
    ".agents/skills/**",
    "apps/sso/public/cap/**",
    "apps/iam-backend/src/platform/db/migrations/**",
    "**/{.cache,.turbo,coverage,dist,generated,node_modules,out,playwright-report,test-results}/**",
  ],
  extends: ["stylelint-config-standard"],
  customSyntax: "postcss-less",
  rules: {
    "color-function-alias-notation": null,
    "color-function-notation": null,
    "media-feature-range-notation": null,
  },
};
