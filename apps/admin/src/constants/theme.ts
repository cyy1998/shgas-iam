const ink = "#182535";
const primary = "#1855ad";
const primaryHover = "#134993";
const primaryActive = "#0d3974";
const selectedHover = "#dceaff";
const success = "#12654c";
const warning = "#854600";
const error = "#a02016";
const errorHover = "#881b14";
const errorBgHover = "#ffe5e1";
const border = "#738194";
const muted = "#596879";

const token = {
  colorTextBase: ink,
  colorText: ink,
  colorTextSecondary: "#465769",
  colorTextTertiary: "#506174",
  colorTextQuaternary: muted,
  colorBgContainer: "#fff",
  colorBgLayout: "#f4f6f8",
  colorBorder: border,
  colorBorderDisabled: border,
  colorBorderSecondary: "#e4e8ed",
  colorPrimary: primary,
  colorPrimaryHover: primaryHover,
  colorPrimaryActive: primaryActive,
  colorPrimaryTextHover: primaryHover,
  colorPrimaryBg: "#e8f1ff",
  colorPrimaryBgHover: selectedHover,
  colorPrimaryBorder: primary,
  colorPrimaryBorderHover: primaryHover,
  colorLink: primary,
  colorLinkHover: primaryHover,
  colorLinkActive: primaryActive,
  colorInfo: primary,
  colorInfoHover: primaryHover,
  colorInfoTextHover: primaryHover,
  colorInfoBg: "#eef5ff",
  colorInfoBgHover: selectedHover,
  colorInfoBorder: "#3269a9",
  colorInfoBorderHover: primary,
  colorSuccess: success,
  colorSuccessHover: success,
  colorSuccessTextHover: success,
  colorSuccessBg: "#ebf9f2",
  colorSuccessBgHover: "#def3e8",
  colorSuccessBorder: "#37785e",
  colorSuccessBorderHover: success,
  colorWarning: warning,
  colorWarningHover: warning,
  colorWarningTextHover: warning,
  colorWarningBg: "#fff6e4",
  colorWarningBgHover: "#ffedc7",
  colorWarningBorder: "#985d14",
  colorWarningBorderHover: warning,
  colorError: error,
  colorErrorHover: errorHover,
  colorErrorTextHover: errorHover,
  colorErrorBg: "#fff1ef",
  colorErrorBgHover: errorBgHover,
  colorErrorBgFilledHover: errorBgHover,
  colorErrorBgActive: "#ffd7d1",
  colorErrorBorder: "#b64539",
  colorErrorBorderHover: error,
  controlOutline: primary,
  colorErrorOutline: error,
  colorWarningOutline: warning,
  controlItemBgActiveDisabled: "#edf0f3",
  borderRadius: 8,
};

const formControlTokens = {
  colorBorder: border,
  hoverBorderColor: primaryHover,
  activeBorderColor: primary,
};

const inputTokens = {
  ...formControlTokens,
  activeShadow: `0 0 0 1px ${primary}`,
};

export const adminTheme = {
  cssVar: { key: "iam-admin-theme" },
  token,
  components: {
    Button: {
      controlHeight: 36,
      fontWeight: 500,
      primaryShadow: "none",
      dangerShadow: "none",
    },
    Card: {
      borderRadiusLG: 8,
    },
    Table: {
      headerBg: token.colorBgContainer,
      cellPaddingBlockSM: 8,
      cellFontSizeSM: 14,
      headerColor: muted,
      fontWeightStrong: 500,
      rowHoverBg: "#f7f8fa",
    },
    Form: { labelColor: token.colorTextSecondary, labelFontSize: 13 },
    Input: inputTokens,
    InputNumber: inputTokens,
    Mentions: inputTokens,
    DatePicker: {
      ...inputTokens,
      cellHoverWithRangeBg: selectedHover,
      cellRangeBorderColor: primary,
    },
    Select: {
      ...formControlTokens,
      activeOutlineColor: primary,
    },
    Switch: {
      colorTextQuaternary: "#69798a",
      colorTextTertiary: "#526377",
      opacityLoading: 0.9,
    },
  },
};
