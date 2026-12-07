import { copyTextToClipboard } from "@admin/utils/clipboard";
import { afterEach, expect, it, vi } from "vitest";

const originalExecCommand = Object.getOwnPropertyDescriptor(document, "execCommand");

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalExecCommand) {
    Object.defineProperty(document, "execCommand", originalExecCommand);
  } else {
    Reflect.deleteProperty(document, "execCommand");
  }
});

it("copies with the clipboard API when available", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  expect(await copyTextToClipboard("关联 ID")).toBe(true);
  expect(writeText).toHaveBeenCalledWith("关联 ID");
});

it.each(["missing", "rejected"])(
  "selects the requested text and cleans up when clipboard access is %s",
  async (mode) => {
    vi.stubGlobal(
      "navigator",
      mode === "missing" ? {} : { clipboard: { writeText: vi.fn().mockRejectedValue(new Error()) } },
    );
    const execCommand = vi.fn(() => {
      const textarea = document.querySelector("textarea");
      expect(textarea?.value).toBe("关联 ID");
      expect(textarea?.selectionStart).toBe(0);
      expect(textarea?.selectionEnd).toBe("关联 ID".length);
      return true;
    });
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    expect(await copyTextToClipboard("关联 ID")).toBe(true);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(document.querySelector("textarea")).toBeNull();
  },
);

it.each([
  () => false,
  () => {
    throw new Error("copy failed");
  },
])("reports a failed legacy copy and removes the textarea", async (execCommand) => {
  vi.stubGlobal("navigator", {});
  Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
  expect(await copyTextToClipboard("关联 ID")).toBe(false);
  expect(document.querySelector("textarea")).toBeNull();
});
