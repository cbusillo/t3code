import { describe, expect, it } from "vitest";

import { sanitizeVisibleAssistantText } from "./assistantText.js";

describe("sanitizeVisibleAssistantText", () => {
  it("strips a leading inline context header", () => {
    expect(sanitizeVisibleAssistantText("Context: compacted handoff\n\nReal answer.")).toBe(
      "Real answer.",
    );
  });

  it("strips a leading multiline context section", () => {
    expect(
      sanitizeVisibleAssistantText("Context:\nrepo: t3code\nthread: abc\n\nReal answer."),
    ).toBe("Real answer.");
  });

  it("strips a leading system status section", () => {
    expect(
      sanitizeVisibleAssistantText(
        "== System Status ==\nmode: owner\nsession: active\n\nReal answer.",
      ),
    ).toBe("Real answer.");
  });

  it("strips stacked preamble sections before visible content", () => {
    expect(
      sanitizeVisibleAssistantText(
        [
          "Context: compacted handoff",
          "",
          "== System Status ==",
          "mode: owner",
          "session: active",
          "",
          "Actual assistant response.",
        ].join("\n"),
      ),
    ).toBe("Actual assistant response.");
  });

  it("leaves normal assistant text unchanged", () => {
    expect(sanitizeVisibleAssistantText("Context: this repo uses Bun for tooling.")).toBe(
      "Context: this repo uses Bun for tooling.",
    );
  });
});
