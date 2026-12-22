import { theme } from "antd";
import { describe, expect, it } from "vitest";
import { adminTheme } from "../theme";

const token = theme.getDesignToken(adminTheme);

function rgba(color: string) {
  if (color.startsWith("#")) {
    const hex = color.slice(1);
    const expanded = hex.length <= 4 ? hex.replace(/./g, "$&$&") : hex;
    const pairs = expanded.match(/../g) ?? [];
    const [r, g, b, a = 255] = pairs.map((pair) => Number.parseInt(pair, 16));
    return [r, g, b, a / 255];
  }
  const rgb = color.match(/^rgba?\((.+)\)$/);
  if (!rgb) throw new Error(`Unsupported color ${color}`);
  return rgb[1].split(",").map(Number);
}

function composite(color: string, backdrop = [255, 255, 255], opacity = 1) {
  const [r, g, b, a = 1] = rgba(color);
  const alpha = a * opacity;
  return [r, g, b].map((value, i) => value * alpha + backdrop[i] * (1 - alpha));
}

function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map((value) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe.each(["colorBgContainer", "colorBgLayout"] as const)("admin theme on %s", (surface) => {
  const canvas = composite(token[surface]);

  function check(foreground: string, background = token[surface], minimum = 4.5, opacity = 1) {
    const base = composite(background, canvas);
    const bg = luminance(base);
    const fg = luminance(composite(foreground, base, opacity));
    expect(
      (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
      `${foreground} on ${background}`,
    ).toBeGreaterThanOrEqual(minimum);
  }

  it.each([
    "colorText",
    "colorTextSecondary",
    "colorTextDescription",
    "colorTextPlaceholder",
    "colorTextDisabled",
    "colorLink",
    "colorLinkHover",
    "colorLinkActive",
    "colorError",
  ] as const)("keeps %s readable", (name) => {
    check(token[name]);
  });

  it("keeps disabled fields and adjacent calendar dates readable", () => {
    check(token.colorTextDisabled, token.colorBgContainerDisabled);
    check(token.colorTextDisabled, token.controlItemBgHover);
    check(token.colorTextDisabled, token.controlItemBgActiveDisabled);
    check(token.colorTextPlaceholder, token.colorBgContainerDisabled);
  });

  it.each(["Primary", "Info", "Success", "Warning", "Error"] as const)(
    "keeps %s labels, descriptions and borders distinct",
    (kind) => {
      const bg = token[`color${kind}Bg`];
      const border = token[`color${kind}Border`];
      check(token.colorText, bg);
      check(token.colorTextDescription, bg);
      check(token[`color${kind}`], bg);
      check(token[`color${kind}Text`], bg);
      check(token[`color${kind}TextHover`], token[`color${kind}BgHover`]);
      check(border, bg, 3);
      check(border, token[surface], 3);
    },
  );

  it("keeps danger actions readable while hovering or pressing", () => {
    check(token.colorError, token.colorErrorBgFilledHover);
    check(token.colorError, token.colorErrorBgActive);
  });

  it.each([
    "colorPrimary",
    "colorPrimaryHover",
    "colorPrimaryActive",
    "colorError",
    "colorErrorHover",
    "colorErrorActive",
  ] as const)("keeps white text readable on %s", (name) => {
    check(token.colorTextLightSolid, token[name]);
  });

  it.each(["controlItemBgActive", "controlItemBgActiveHover"] as const)("keeps selections readable on %s", (name) => {
    check(token.colorText, token[name]);
    check(token.colorPrimary, token[name]);
    check(token.colorPrimaryBorder, token[name], 3);
  });

  it("keeps controls and focus indicators distinct", () => {
    for (const color of [
      token.colorBorder,
      token.colorBorderDisabled,
      token.controlOutline,
      token.colorPrimaryBorder,
      token.colorErrorOutline,
      token.colorWarningOutline,
      token.colorTextQuaternary,
      adminTheme.components.Select.activeOutlineColor,
    ]) {
      check(color, token[surface], 3);
    }
  });

  it("keeps switch tracks distinct even when disabled", () => {
    const { colorTextQuaternary, colorTextTertiary, opacityLoading } = { ...token, ...adminTheme.components.Switch };
    check(colorTextTertiary, token[surface], 3);
    check(colorTextQuaternary, token[surface], 3, opacityLoading);
    check(token.colorPrimary, token[surface], 3, opacityLoading);
  });

  it.each(["Input", "InputNumber", "Mentions", "DatePicker", "Select"] as const)(
    "keeps %s borders distinct",
    (name) => {
      const control = adminTheme.components[name];
      for (const color of [control.colorBorder, control.hoverBorderColor, control.activeBorderColor]) {
        check(color, token[surface], 3);
      }
    },
  );
});
