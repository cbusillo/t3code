import { describe, expect, it } from "vitest";

import {
  DEFAULT_SESSION_OWNERSHIP,
  buildSessionOwnership,
  decodeNativeSessionOwnership,
  readEveryCodeConversationIdFromResumeCommand,
  refreshSessionOwnershipCwd,
  resolveSessionOwnership,
  sessionOwnershipEquals,
} from "./sessionOwnership.ts";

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
      tuiResumeCommand: "code resume 550e8400-e29b-41d4-a716-446655440000",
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

  it("refreshes the stored resume command when the effective cwd changes", () => {
    expect(
      refreshSessionOwnershipCwd({
        ownership: {
          owner: "web",
          tuiResumeCommand: "code resume 550e8400-e29b-41d4-a716-446655440000 -C /old/cwd",
        },
        provider: "everyCode",
        cwd: "/new/cwd",
      }),
    ).toEqual({
      owner: "web",
      tuiResumeCommand: "code resume 550e8400-e29b-41d4-a716-446655440000 -C /new/cwd",
    });
  });

  it("refreshes non-UUID Every Code conversation ids without truncating them", () => {
    expect(
      refreshSessionOwnershipCwd({
        ownership: {
          owner: "web",
          tuiResumeCommand:
            "code resume 'conv_local-overlay-8afe25787724-2af88e04f956' -C /old/cwd",
        },
        provider: "everyCode",
        cwd: "/new/cwd",
      }),
    ).toEqual({
      owner: "web",
      tuiResumeCommand: "code resume conv_local-overlay-8afe25787724-2af88e04f956 -C /new/cwd",
    });
  });

  it("maps native app-server ownership to orchestration ownership", () => {
    expect(
      decodeNativeSessionOwnership({
        owner: "client",
        tuiResumeCommand: "code resume conv-123",
      }),
    ).toEqual({
      owner: "web",
      tuiResumeCommand: "code resume conv-123",
    });
  });

  it("reads the conversation id back out of a resume command", () => {
    expect(
      readEveryCodeConversationIdFromResumeCommand(
        "code resume 'conv_local-overlay-8afe25787724-2af88e04f956' -C /repo/project",
      ),
    ).toBe("conv_local-overlay-8afe25787724-2af88e04f956");
  });

  it("normalizes missing ownership to the default web owner", () => {
    expect(resolveSessionOwnership(undefined)).toEqual(DEFAULT_SESSION_OWNERSHIP);
  });

  it("compares ownership after normalization", () => {
    expect(sessionOwnershipEquals(undefined, { owner: "web", tuiResumeCommand: null })).toBe(true);
    expect(sessionOwnershipEquals(undefined, { owner: "tui", tuiResumeCommand: null })).toBe(false);
  });
});
