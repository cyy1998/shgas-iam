// Vitest re-runs setupFiles per file under isolate: false, while this import stays cached per worker.
import "./setup-jsdom";

import "@testing-library/jest-dom/vitest";
import { act, cleanup, configure } from "@testing-library/react";
import { ConfigProvider, Modal, message } from "antd";
import { createElement } from "react";
import { afterAll, afterEach, vi } from "vitest";
import { domConfig } from "./dom-config";
import { resetTestAccess } from "./render";

const nativeSetImmediate = globalThis.setImmediate;
const nativeSetTimeout = globalThis.setTimeout;
configure({ asyncUtilTimeout: process.env.CI ? 10_000 : 3000 });

ConfigProvider.config({ holderRender: (children) => createElement(ConfigProvider, domConfig, children) });

afterEach(async () => {
  cleanup();
  await new Promise<void>((resolve) => nativeSetTimeout(resolve, 0));
  await act(async () => {
    Modal.destroyAll();
    message.destroy();
  });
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
