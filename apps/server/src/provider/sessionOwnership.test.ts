import { describe, expect, it } from "vitest";

import { buildSessionOwnership } from "./sessionOwnership.ts";

describe("buildSessionOwnership", () => {
  it("builds a TUI resume command for Every Code sessions", () => {
    expect(
      buildSessionOwnership({
        owner: "web",
        provider: "everyCode",
        cwd: "/repo/project with spaces",
        resumeCursor: {
          conversationId: "550e8400-e29b-41d4-a716-446655440000",
        },
      }),
    ).toEqual({
      owner: "web",
      tuiResumeCommand:
        "code resume 550e8400-e29b-41d4-a716-446655440000 -C '/repo/project with spaces'",
    });
  });

  it("preserves an existing resume command when the latest session payload cannot rebuild one", () => {
    expect(
      buildSessionOwnership({
        owner: "tui",
        provider: "everyCode",
        previous: {
          owner: "web",
          tuiResumeCommand: "code resume 550e8400-e29b-41d4-a716-446655440000",
        },
      }),
    ).toEqual({
      owner: "tui",
      tuiResumeCommand: null,
    });
  });

  it("does not build a TUI resume command for non-Every Code providers", () => {
    expect(
      buildSessionOwnership({
        owner: "web",
        provider: "codex",
        resumeCursor: {
          conversationId: "550e8400-e29b-41d4-a716-446655440000",
        },
      }),
    ).toEqual({
      owner: "web",
      tuiResumeCommand: null,
    });
  });
});
