import { describe, expect, it } from "vitest";

import { isSyntheticManagedProjectPath, isSyntheticManagedThread } from "./syntheticProjects";

describe("isSyntheticManagedProjectPath", () => {
  it("recognizes synthetic managed Code worktrees", () => {
    expect(
      isSyntheticManagedProjectPath(
        "/Users/test/.code/working/mediaforce/branches/code-code-gpt-5-4-use-browser-ui-review-skill",
      ),
    ).toBe(true);
  });

  it("does not hide ordinary projects", () => {
    expect(isSyntheticManagedProjectPath("/Users/test/Developer/t3code")).toBe(false);
  });

  it("does not hide non-synthetic managed branches", () => {
    expect(
      isSyntheticManagedProjectPath(
        "/Users/test/.code/working/mediaforce/branches/feature-real-work",
      ),
    ).toBe(false);
  });
});

describe("isSyntheticManagedThread", () => {
  it("recognizes synthetic managed worktrees from thread worktree paths", () => {
    expect(
      isSyntheticManagedThread({
        worktreePath:
          "/Users/test/.code/working/mediaforce/branches/code-code-gpt-5-4-use-browser-ui-review-skill",
      }),
    ).toBe(true);
  });

  it("recognizes synthetic managed worktrees from TUI resume commands even when project cwd is normal", () => {
    expect(
      isSyntheticManagedThread({
        tuiResumeCommand:
          "code resume conv-123 -C /Users/test/.code/working/mediaforce/branches/code-code-gpt-5-4-use-browser-ui-review-skill",
      }),
    ).toBe(true);
  });

  it("does not hide ordinary threads", () => {
    expect(
      isSyntheticManagedThread({
        branch: "feature/real-work",
        worktreePath: "/Users/test/Developer/t3code",
        tuiResumeCommand: "code resume conv-123 -C /Users/test/Developer/t3code",
      }),
    ).toBe(false);
  });
});
