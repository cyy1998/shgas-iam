export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Try the legacy copy path if the browser rejects clipboard access.
  }

  try {
    const focusedElement = document.activeElement;
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.readOnly = true;
    textarea.style.position = "fixed";
    textarea.style.insetInlineStart = "-9999px";
    document.body.append(textarea);
    try {
      textarea.select();
      return document.execCommand("copy");
    } finally {
      textarea.remove();
      if (focusedElement instanceof HTMLElement) focusedElement.focus({ preventScroll: true });
    }
  } catch {
    return false;
  }
}
