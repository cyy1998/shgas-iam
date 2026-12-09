/// <reference types="vitest/jsdom" />
import "./disable-motion";

import "@testing-library/jest-dom/vitest";
import { act, cleanup, configure } from "@testing-library/react";
import { ConfigProvider, Modal, message } from "antd";
import { createElement } from "react";
import { afterAll, afterEach, beforeEach, vi } from "vitest";
import { domConfig } from "./dom-config";
import { resetTestAccess } from "./render";

const nativeSetImmediate = globalThis.setImmediate;
const nativeSetTimeout = globalThis.setTimeout;
configure({ asyncUtilTimeout: 3000 });

beforeEach(() => {
  ConfigProvider.config({ holderRender: (children) => createElement(ConfigProvider, domConfig, children) });
});

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

class IntersectionObserverMock {
  readonly root = null;
  readonly rootMargin = "";
  readonly thresholds = [];

  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

Object.defineProperty(window, "ResizeObserver", {
  writable: true,
  value: ResizeObserverMock,
});

Object.defineProperty(window, "IntersectionObserver", {
  writable: true,
  value: IntersectionObserverMock,
});

jsdom.virtualConsole.removeAllListeners("jsdomError");
jsdom.virtualConsole.forwardTo(console, {
  jsdomErrors: ["not-implemented", "resource-loading", "unhandled-exception"],
});

Object.defineProperty(window, "scrollTo", {
  writable: true,
  value: () => {},
});

const nativeGetComputedStyle = window.getComputedStyle.bind(window);

Object.defineProperty(window, "getComputedStyle", {
  writable: true,
  value: (element: Element) => nativeGetComputedStyle(element),
});

// Mute Ant Design cssinjs dynamic stylesheets in jsdom so getComputedStyle does not
// re-match thousands of visual-only CSS rules on every Testing Library query, while
// keeping Ant Design's class-based visibility rules intact.
const mutedStyleText = new WeakMap<HTMLStyleElement, string>();

function muteDynamicAntdStyle<T extends Node>(node: T): T {
  if (node instanceof HTMLStyleElement && node.hasAttribute("data-rc-order")) {
    mutedStyleText.set(node, node.textContent ?? "");
    node.textContent = "";
    Object.defineProperty(node, "innerHTML", {
      configurable: true,
      get: () => mutedStyleText.get(node) ?? "",
      set: (value: string) => {
        mutedStyleText.set(node, value);
      },
    });
  }
  return node;
}

const antdVisibilityStyle = document.createElement("style");
antdVisibilityStyle.textContent =
  [
    ".ant-drawer-content-wrapper-hidden",
    ".ant-tabs-tabpane-hidden",
    ".ant-tabs-dropdown-hidden",
    ".ant-select-dropdown-hidden",
    ".ant-dropdown-hidden",
    ".ant-dropdown-menu-hidden",
    ".ant-dropdown-menu-submenu-hidden",
    ".ant-menu-hidden",
    ".ant-menu-submenu-hidden",
    ".ant-popover-hidden",
    ".ant-tooltip-hidden",
    ".ant-picker-dropdown-hidden",
    ".ant-cascader-dropdown-hidden",
    ".ant-collapse-content-hidden",
    ".ant-modal-wrap-hidden",
    ".ant-tag-hidden",
    ".ant-spin-hidden",
  ].join(",") + "{display:none!important}";
document.head.appendChild(antdVisibilityStyle);

const nativeHeadAppendChild = document.head.appendChild.bind(document.head);
const nativeHeadInsertBefore = document.head.insertBefore.bind(document.head);
document.head.appendChild = ((node: Node) =>
  nativeHeadAppendChild(muteDynamicAntdStyle(node))) as typeof document.head.appendChild;
document.head.insertBefore = ((node: Node, child: Node | null) =>
  nativeHeadInsertBefore(muteDynamicAntdStyle(node), child)) as typeof document.head.insertBefore;

Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
  writable: true,
  value: () => {},
});

afterEach(async () => {
  cleanup();
  await new Promise<void>((resolve) => nativeSetTimeout(resolve, 0));
  if (document.querySelector(".ant-message, .ant-modal-root")) {
    await act(async () => {
      Modal.destroyAll();
      message.destroy();
    });
  }
  ConfigProvider.config({ holderRender: undefined });
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  resetTestAccess();
  vi.clearAllMocks();
});

afterAll(async () => {
  await act(async () => {
    await new Promise<void>((resolve) => nativeSetTimeout(resolve, 0));
    await new Promise<void>((resolve) => nativeSetImmediate(resolve));
    await new Promise<void>((resolve) => nativeSetImmediate(resolve));
  });
});
