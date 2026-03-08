const CLIPBOARD_UNAVAILABLE_ERROR = "Clipboard API unavailable.";
const CLIPBOARD_REJECTED_ERROR = "Copy command was rejected.";

export async function copyTextToClipboard(text: string): Promise<void> {
  const clipboard = globalThis.navigator?.clipboard;

  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return;
    } catch {
      // Fall through to the legacy copy path when async clipboard access is blocked.
    }
  }

  const doc = globalThis.document;
  if (
    doc == null ||
    doc.body == null ||
    typeof doc.createElement !== "function" ||
    typeof doc.execCommand !== "function"
  ) {
    throw new Error(CLIPBOARD_UNAVAILABLE_ERROR);
  }

  const textarea = doc.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "0";
  textarea.style.opacity = "0";

  doc.body.appendChild(textarea);

  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange?.(0, text.length);

    if (!doc.execCommand("copy")) {
      throw new Error(CLIPBOARD_REJECTED_ERROR);
    }
  } finally {
    doc.body.removeChild(textarea);
  }
}

export { CLIPBOARD_REJECTED_ERROR, CLIPBOARD_UNAVAILABLE_ERROR };
