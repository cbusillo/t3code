import { describe, expect, it } from "vitest";

import {
  DEFAULT_THREAD_OWNERSHIP,
  getTuiOwnedThreadMutationTitle,
  getTuiOwnedThreadReadOnlyReason,
  isTuiOwnedSession,
  resolveThreadOwnership,
  threadOwnershipEquals,
} from "./threadOwnership";

describe("threadOwnership", () => {
  it("detects TUI-owned sessions", () => {
    expect(
      isTuiOwnedSession({
        ownership: {
          owner: "tui",
          tuiResumeCommand: "code resume conv-123",
        },
      } as never),
    ).toBe(true);
    expect(
      isTuiOwnedSession({
        ownership: {
          owner: "web",
          tuiResumeCommand: null,
        },
      } as never),
    ).toBe(false);
    expect(isTuiOwnedSession(null)).toBe(false);
  });

  it("returns consistent read-only copy", () => {
    expect(getTuiOwnedThreadMutationTitle("sending another turn")).toBe(
      "Take over in web before sending another turn.",
    );
    expect(getTuiOwnedThreadReadOnlyReason()).toBe(
      "This thread is currently owned by the TUI. Take over in web to edit here.",
    );
  });

  it("normalizes missing ownership to the default web owner", () => {
    expect(resolveThreadOwnership(undefined)).toEqual(DEFAULT_THREAD_OWNERSHIP);
  });

  it("compares ownership after normalization", () => {
    expect(
      threadOwnershipEquals(undefined, { ownership: { owner: "web", tuiResumeCommand: null } }),
    ).toBe(true);
    expect(
      threadOwnershipEquals(undefined, { ownership: { owner: "tui", tuiResumeCommand: null } }),
    ).toBe(false);
  });
});
