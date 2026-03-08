import { afterEach, describe, expect, it, vi } from "vitest";

import { CLIPBOARD_UNAVAILABLE_ERROR, copyTextToClipboard } from "./clipboard";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("copyTextToClipboard", () => {
  it("uses navigator.clipboard.writeText when available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    await copyTextToClipboard("hello");

    expect(writeText).toHaveBeenCalledWith("hello");
  });

  it("falls back to document.execCommand when async clipboard access fails", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("blocked"));
    const appendChild = vi.fn();
    const removeChild = vi.fn();
    const execCommand = vi.fn(() => true);
    const textarea = {
      value: "",
      style: {},
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    };

    vi.stubGlobal("navigator", { clipboard: { writeText } });
    vi.stubGlobal("document", {
      body: {
        appendChild,
        removeChild,
      },
      createElement: vi.fn(() => textarea),
      execCommand,
    });

    await copyTextToClipboard("fallback");

    expect(writeText).toHaveBeenCalledWith("fallback");
    expect(appendChild).toHaveBeenCalledWith(textarea);
    expect(textarea.focus).toHaveBeenCalledTimes(1);
    expect(textarea.select).toHaveBeenCalledTimes(1);
    expect(textarea.setSelectionRange).toHaveBeenCalledWith(0, 8);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(removeChild).toHaveBeenCalledWith(textarea);
  });

  it("throws when no clipboard mechanism is available", async () => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("document", undefined);

    await expect(copyTextToClipboard("nope")).rejects.toThrow(
      CLIPBOARD_UNAVAILABLE_ERROR,
    );
  });
});
