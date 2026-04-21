import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  mergeTuiSessionCatalogs,
  mergeTuiSessionEntries,
  parseTuiSessionCatalog,
  parseTuiSessionRollout,
  readRecentTuiSessionRolloutEntries,
  readSyntheticReviewSessionIdsFromRollouts,
  resolveTuiSessionCatalogPaths,
  resolveTuiSessionManagedWorkingRoots,
  resolveTuiSessionRolloutRoots,
} from "./tuiSessionCatalog.js";

describe("tuiSessionCatalog", () => {
  it("returns recent non-archived resumable sessions in descending activity order", () => {
    const catalog = [
      JSON.stringify({
        session_id: "session-new",
        rollout_path: "sessions/2026/04/20/rollout-session-new.jsonl",
        cwd_real: "/Users/test/project-two",
        cwd_display: "/Users/test/project-two",
        created_at: "2026-04-20T20:00:00.000Z",
        last_event_at: "2026-04-20T20:05:00.000Z",
        message_count: 12,
        last_user_snippet: "Newest prompt",
        archived: false,
        deleted: false,
      }),
      JSON.stringify({
        session_id: "session-old",
        cwd_real: "/Users/test/project-one",
        created_at: "2026-04-20T19:00:00.000Z",
        last_event_at: "2026-04-20T19:30:00.000Z",
        message_count: 7,
        archived: false,
        deleted: false,
      }),
      JSON.stringify({
        session_id: "session-archived",
        cwd_real: "/Users/test/project-archived",
        created_at: "2026-04-20T18:00:00.000Z",
        last_event_at: "2026-04-20T18:05:00.000Z",
        archived: true,
        deleted: false,
      }),
      "not-json",
    ].join("\n");

    expect(parseTuiSessionCatalog(catalog)).toEqual([
      {
        sessionId: "session-new",
        rolloutPath: "sessions/2026/04/20/rollout-session-new.jsonl",
        cwd: "/Users/test/project-two",
        displayCwd: "/Users/test/project-two",
        createdAt: "2026-04-20T20:00:00.000Z",
        lastEventAt: "2026-04-20T20:05:00.000Z",
        messageCount: 12,
        lastUserSnippet: "Newest prompt",
        resumeCommand: "code resume session-new -C /Users/test/project-two",
      },
      {
        sessionId: "session-old",
        cwd: "/Users/test/project-one",
        displayCwd: "/Users/test/project-one",
        createdAt: "2026-04-20T19:00:00.000Z",
        lastEventAt: "2026-04-20T19:30:00.000Z",
        messageCount: 7,
        resumeCommand: "code resume session-old -C /Users/test/project-one",
      },
    ]);
  });

  it("prefers configured and standard Codex home paths before the fork home path", () => {
    expect(
      resolveTuiSessionCatalogPaths({
        configuredCodeHome: "/tmp/configured-home",
        envCodeHome: "/tmp/env-home",
      }),
    ).toEqual([
      "/tmp/configured-home/sessions/index/catalog.jsonl",
      "/tmp/env-home/sessions/index/catalog.jsonl",
      `${homedir()}/.codex/sessions/index/catalog.jsonl`,
      `${homedir()}/.code/sessions/index/catalog.jsonl`,
    ]);
  });

  it("resolves matching managed working roots for candidate code homes", () => {
    expect(
      resolveTuiSessionManagedWorkingRoots({
        configuredCodeHome: "/tmp/configured-home",
        envCodeHome: "/tmp/env-home",
      }),
    ).toEqual([
      "/tmp/configured-home/working",
      "/tmp/env-home/working",
      `${homedir()}/.codex/working`,
      `${homedir()}/.code/working`,
    ]);
  });

  it("resolves sessions roots for rollout fallback scanning", () => {
    expect(
      resolveTuiSessionRolloutRoots({
        configuredCodeHome: "/tmp/configured-home",
        envCodeHome: "/tmp/env-home",
      }),
    ).toEqual([
      "/tmp/configured-home/sessions",
      "/tmp/env-home/sessions",
      `${homedir()}/.codex/sessions`,
      `${homedir()}/.code/sessions`,
    ]);
  });

  it("merges sessions from every candidate catalog and keeps the newest copy per session", () => {
    const sharedSession = JSON.stringify({
      session_id: "session-shared",
      cwd_real: "/Users/test/project-shared",
      created_at: "2026-04-20T18:00:00.000Z",
      last_event_at: "2026-04-20T18:10:00.000Z",
      archived: false,
      deleted: false,
    });
    const newerSharedSession = JSON.stringify({
      session_id: "session-shared",
      cwd_real: "/Users/test/project-shared",
      created_at: "2026-04-20T18:00:00.000Z",
      last_event_at: "2026-04-20T18:20:00.000Z",
      archived: false,
      deleted: false,
    });

    expect(
      mergeTuiSessionCatalogs([
        [
          JSON.stringify({
            session_id: "session-home-a",
            cwd_real: "/Users/test/project-a",
            created_at: "2026-04-20T20:00:00.000Z",
            last_event_at: "2026-04-20T20:10:00.000Z",
            archived: false,
            deleted: false,
          }),
          sharedSession,
        ].join("\n"),
        [
          JSON.stringify({
            session_id: "session-home-b",
            cwd_real: "/Users/test/project-b",
            created_at: "2026-04-20T21:00:00.000Z",
            last_event_at: "2026-04-20T21:10:00.000Z",
            archived: false,
            deleted: false,
          }),
          newerSharedSession,
        ].join("\n"),
      ]),
    ).toEqual([
      {
        sessionId: "session-home-b",
        cwd: "/Users/test/project-b",
        displayCwd: "/Users/test/project-b",
        createdAt: "2026-04-20T21:00:00.000Z",
        lastEventAt: "2026-04-20T21:10:00.000Z",
        messageCount: 0,
        resumeCommand: "code resume session-home-b -C /Users/test/project-b",
      },
      {
        sessionId: "session-home-a",
        cwd: "/Users/test/project-a",
        displayCwd: "/Users/test/project-a",
        createdAt: "2026-04-20T20:00:00.000Z",
        lastEventAt: "2026-04-20T20:10:00.000Z",
        messageCount: 0,
        resumeCommand: "code resume session-home-a -C /Users/test/project-a",
      },
      {
        sessionId: "session-shared",
        cwd: "/Users/test/project-shared",
        displayCwd: "/Users/test/project-shared",
        createdAt: "2026-04-20T18:00:00.000Z",
        lastEventAt: "2026-04-20T18:20:00.000Z",
        messageCount: 0,
        resumeCommand: "code resume session-shared -C /Users/test/project-shared",
      },
    ]);
  });

  it("preserves richer non-null metadata when newer rollout rows share the same session id", () => {
    expect(
      mergeTuiSessionEntries([
        {
          sessionId: "session-shared",
          rolloutPath: "sessions/2026/04/21/rollout-session-shared.jsonl",
          cwd: "/Users/test/project/subdir",
          displayCwd: "/Users/test/project/subdir",
          createdAt: "2026-04-20T20:00:00.000Z",
          lastEventAt: "2026-04-21T00:00:00.000Z",
          messageCount: 10,
          lastUserSnippet: "newer rollout snippet",
          resumeCommand: "code resume session-shared -C /Users/test/project/subdir",
        },
        {
          sessionId: "session-shared",
          rolloutPath: "sessions/2026/04/20/rollout-session-shared.jsonl",
          cwd: "/Users/test/project/subdir",
          displayCwd: "/Users/test/project/subdir",
          gitProjectRoot: "/Users/test/project",
          gitBranch: "feature/preserved-metadata",
          createdAt: "2026-04-20T19:00:00.000Z",
          lastEventAt: "2026-04-20T23:00:00.000Z",
          messageCount: 8,
          resumeCommand: "code resume session-shared -C /Users/test/project/subdir",
        },
      ]),
    ).toEqual([
      {
        sessionId: "session-shared",
        rolloutPath: "sessions/2026/04/21/rollout-session-shared.jsonl",
        cwd: "/Users/test/project/subdir",
        displayCwd: "/Users/test/project/subdir",
        gitProjectRoot: "/Users/test/project",
        gitBranch: "feature/preserved-metadata",
        createdAt: "2026-04-20T19:00:00.000Z",
        lastEventAt: "2026-04-21T00:00:00.000Z",
        messageCount: 10,
        lastUserSnippet: "newer rollout snippet",
        resumeCommand: "code resume session-shared -C /Users/test/project/subdir",
      },
    ]);
  });

  it("filters managed synthetic agent and review sessions from the catalog", () => {
    const catalog = [
      JSON.stringify({
        session_id: "session-agent",
        cwd_real: "/Users/test/.code/working/project/branches/code-code-gpt-5-4-task",
        cwd_display: "/Users/test/.code/working/project/branches/code-code-gpt-5-4-task",
        git_project_root: "/Users/test/.code/working/project/branches/code-code-gpt-5-4-task",
        git_branch: "code-code-gpt-5-4-task",
        created_at: "2026-04-20T20:00:00.000Z",
        last_event_at: "2026-04-20T20:05:00.000Z",
        archived: false,
        deleted: false,
      }),
      JSON.stringify({
        session_id: "session-review",
        cwd_real: "/Users/test/.code/working/project/branches/auto-review-1234abcd",
        cwd_display: "/Users/test/.code/working/project/branches/auto-review-1234abcd",
        git_project_root: "/Users/test/.code/working/project/branches/auto-review-1234abcd",
        created_at: "2026-04-20T20:10:00.000Z",
        last_event_at: "2026-04-20T20:15:00.000Z",
        last_user_snippet:
          "Some later follow-up text that no longer matches the initial review prompt",
        archived: false,
        deleted: false,
      }),
      JSON.stringify({
        session_id: "session-context-legit",
        cwd_real: "/Users/test/project-real",
        cwd_display: "/Users/test/project-real",
        git_project_root: "/Users/test/project-real",
        git_branch: "main",
        created_at: "2026-04-20T20:20:00.000Z",
        last_event_at: "2026-04-20T20:25:00.000Z",
        last_user_snippet: "Context: repo handoff summary for compaction",
        archived: false,
        deleted: false,
      }),
      JSON.stringify({
        session_id: "session-keep",
        cwd_real: "/Users/test/project-real",
        cwd_display: "/Users/test/project-real",
        git_project_root: "/Users/test/project-real",
        git_branch: "main",
        created_at: "2026-04-20T20:30:00.000Z",
        last_event_at: "2026-04-20T20:35:00.000Z",
        last_user_snippet: "Fix the sidebar catalog ordering",
        archived: false,
        deleted: false,
      }),
    ].join("\n");

    expect(
      parseTuiSessionCatalog(catalog, undefined, {
        managedWorkingRoots: ["/Users/test/.code/working"],
        syntheticReviewSessionIds: new Set(["session-review"]),
      }),
    ).toEqual([
      {
        sessionId: "session-keep",
        cwd: "/Users/test/project-real",
        displayCwd: "/Users/test/project-real",
        gitProjectRoot: "/Users/test/project-real",
        gitBranch: "main",
        createdAt: "2026-04-20T20:30:00.000Z",
        lastEventAt: "2026-04-20T20:35:00.000Z",
        messageCount: 0,
        lastUserSnippet: "Fix the sidebar catalog ordering",
        resumeCommand: "code resume session-keep -C /Users/test/project-real",
      },
      {
        sessionId: "session-context-legit",
        cwd: "/Users/test/project-real",
        displayCwd: "/Users/test/project-real",
        gitProjectRoot: "/Users/test/project-real",
        gitBranch: "main",
        createdAt: "2026-04-20T20:20:00.000Z",
        lastEventAt: "2026-04-20T20:25:00.000Z",
        messageCount: 0,
        lastUserSnippet: "Context: repo handoff summary for compaction",
        resumeCommand: "code resume session-context-legit -C /Users/test/project-real",
      },
    ]);
  });

  it("keeps real sessions whose repo path happens to contain an excluded prefix", () => {
    const catalog = [
      JSON.stringify({
        session_id: "session-legit-path",
        cwd_real: "/Users/test/projects/auto-review-tools/app",
        cwd_display: "/Users/test/projects/auto-review-tools/app",
        git_project_root: "/Users/test/projects/auto-review-tools/app",
        git_branch: "main",
        created_at: "2026-04-20T20:40:00.000Z",
        last_event_at: "2026-04-20T20:45:00.000Z",
        last_user_snippet: "Real work in a repo with an awkward name",
        archived: false,
        deleted: false,
      }),
    ].join("\n");

    expect(
      parseTuiSessionCatalog(catalog, undefined, {
        managedWorkingRoots: ["/Users/test/.code/working"],
      }),
    ).toEqual([
      {
        sessionId: "session-legit-path",
        cwd: "/Users/test/projects/auto-review-tools/app",
        displayCwd: "/Users/test/projects/auto-review-tools/app",
        gitProjectRoot: "/Users/test/projects/auto-review-tools/app",
        gitBranch: "main",
        createdAt: "2026-04-20T20:40:00.000Z",
        lastEventAt: "2026-04-20T20:45:00.000Z",
        messageCount: 0,
        lastUserSnippet: "Real work in a repo with an awkward name",
        resumeCommand:
          "code resume session-legit-path -C /Users/test/projects/auto-review-tools/app",
      },
    ]);
  });

  it("keeps managed worktree sessions when the review prompt marker is absent", () => {
    const catalog = [
      JSON.stringify({
        session_id: "session-real-managed-worktree",
        cwd_real: "/Users/test/.code/working/project/branches/auto-review-candidate",
        cwd_display: "/Users/test/.code/working/project/branches/auto-review-candidate",
        git_project_root: "/Users/test/.code/working/project/branches/auto-review-candidate",
        git_branch: "auto-review-candidate",
        created_at: "2026-04-20T20:40:00.000Z",
        last_event_at: "2026-04-20T20:45:00.000Z",
        last_user_snippet: "Work on the auto-review branch name collision bug",
        archived: false,
        deleted: false,
      }),
    ].join("\n");

    expect(
      parseTuiSessionCatalog(catalog, undefined, {
        managedWorkingRoots: ["/Users/test/.code/working"],
      }),
    ).toEqual([
      {
        sessionId: "session-real-managed-worktree",
        cwd: "/Users/test/.code/working/project/branches/auto-review-candidate",
        displayCwd: "/Users/test/.code/working/project/branches/auto-review-candidate",
        gitProjectRoot: "/Users/test/.code/working/project/branches/auto-review-candidate",
        gitBranch: "auto-review-candidate",
        createdAt: "2026-04-20T20:40:00.000Z",
        lastEventAt: "2026-04-20T20:45:00.000Z",
        messageCount: 0,
        lastUserSnippet: "Work on the auto-review branch name collision bug",
        resumeCommand:
          "code resume session-real-managed-worktree -C /Users/test/.code/working/project/branches/auto-review-candidate",
      },
    ]);
  });

  it("filters synthetic sessions using the last branches segment in nested worktree paths", () => {
    const catalog = [
      JSON.stringify({
        session_id: "session-nested-agent",
        cwd_real:
          "/Users/test/projects/branches/customer-repo/.code/working/customer-repo/branches/code-code-gpt-5-4-task",
        cwd_display:
          "/Users/test/projects/branches/customer-repo/.code/working/customer-repo/branches/code-code-gpt-5-4-task",
        git_project_root:
          "/Users/test/projects/branches/customer-repo/.code/working/customer-repo/branches/code-code-gpt-5-4-task",
        created_at: "2026-04-20T20:50:00.000Z",
        last_event_at: "2026-04-20T20:55:00.000Z",
        archived: false,
        deleted: false,
      }),
      JSON.stringify({
        session_id: "session-nested-real",
        cwd_real:
          "/Users/test/projects/branches/customer-repo/.code/working/customer-repo/branches/feature-real-work",
        cwd_display:
          "/Users/test/projects/branches/customer-repo/.code/working/customer-repo/branches/feature-real-work",
        git_project_root:
          "/Users/test/projects/branches/customer-repo/.code/working/customer-repo/branches/feature-real-work",
        created_at: "2026-04-20T21:00:00.000Z",
        last_event_at: "2026-04-20T21:05:00.000Z",
        last_user_snippet: "Keep this visible",
        archived: false,
        deleted: false,
      }),
    ].join("\n");

    expect(
      parseTuiSessionCatalog(catalog, undefined, {
        managedWorkingRoots: ["/Users/test/projects/branches/customer-repo/.code/working"],
      }),
    ).toEqual([
      {
        sessionId: "session-nested-real",
        cwd: "/Users/test/projects/branches/customer-repo/.code/working/customer-repo/branches/feature-real-work",
        displayCwd:
          "/Users/test/projects/branches/customer-repo/.code/working/customer-repo/branches/feature-real-work",
        gitProjectRoot:
          "/Users/test/projects/branches/customer-repo/.code/working/customer-repo/branches/feature-real-work",
        createdAt: "2026-04-20T21:00:00.000Z",
        lastEventAt: "2026-04-20T21:05:00.000Z",
        messageCount: 0,
        lastUserSnippet: "Keep this visible",
        resumeCommand:
          "code resume session-nested-real -C /Users/test/projects/branches/customer-repo/.code/working/customer-repo/branches/feature-real-work",
      },
    ]);
  });

  it("filters synthetic sessions when managed roots are referenced through a symlink alias", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "tui-session-catalog-"));
    const realCodeHome = join(tempRoot, "real-home");
    const realWorkingRoot = join(realCodeHome, "working");
    const aliasedCodeHome = join(tempRoot, "alias-home");

    mkdirSync(join(realWorkingRoot, "project", "branches", "code-code-gpt-5-4-task"), {
      recursive: true,
    });
    symlinkSync(realCodeHome, aliasedCodeHome, "dir");

    try {
      const catalog = [
        JSON.stringify({
          session_id: "session-symlink-agent",
          cwd_real: join(
            aliasedCodeHome,
            "working",
            "project",
            "branches",
            "code-code-gpt-5-4-task",
          ),
          cwd_display: join(
            aliasedCodeHome,
            "working",
            "project",
            "branches",
            "code-code-gpt-5-4-task",
          ),
          git_project_root: join(
            aliasedCodeHome,
            "working",
            "project",
            "branches",
            "code-code-gpt-5-4-task",
          ),
          created_at: "2026-04-20T21:10:00.000Z",
          last_event_at: "2026-04-20T21:15:00.000Z",
          archived: false,
          deleted: false,
        }),
      ].join("\n");

      expect(
        parseTuiSessionCatalog(catalog, undefined, {
          managedWorkingRoots: [realWorkingRoot],
        }),
      ).toEqual([]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("parses resumable live sessions from rollout files", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "tui-session-rollout-parse-"));
    const repoRoot = join(tempRoot, "repo");
    const subdir = join(repoRoot, "apps", "server");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(subdir, { recursive: true });

    try {
      const rollout = [
        JSON.stringify({
          timestamp: "2026-04-21T00:18:00.000Z",
          type: "session_meta",
          payload: {
            id: "session-rollout-live",
            timestamp: "2026-04-14T14:38:56.092Z",
            cwd: subdir,
            git: { branch: "feature/live-resume" },
          },
        }),
        JSON.stringify({
          timestamp: "2026-04-21T00:19:00.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Current live resumed session prompt" }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-04-21T00:20:00.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Working on it" }],
          },
        }),
      ].join("\n");

      expect(
        parseTuiSessionRollout(rollout, "sessions/2026/04/14/rollout-session-rollout-live.jsonl"),
      ).toEqual({
        sessionId: "session-rollout-live",
        rolloutPath: "sessions/2026/04/14/rollout-session-rollout-live.jsonl",
        cwd: subdir,
        displayCwd: subdir,
        gitProjectRoot: repoRoot,
        gitBranch: "feature/live-resume",
        createdAt: "2026-04-14T14:38:56.092Z",
        lastEventAt: "2026-04-21T00:20:00.000Z",
        messageCount: 2,
        lastUserSnippet: "Current live resumed session prompt",
        resumeCommand: `code resume session-rollout-live -C ${subdir}`,
      });
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("reads recent rollout entries when the catalog index is missing a live resumed session", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "tui-session-rollouts-"));
    const codeHome = join(tempRoot, ".code");
    const sessionsRoot = join(codeHome, "sessions");
    const rolloutPath = join(
      sessionsRoot,
      "2026",
      "04",
      "21",
      "rollout-2026-04-14T10-38-56-session-rollout-live.jsonl",
    );

    mkdirSync(join(sessionsRoot, "2026", "04", "21"), { recursive: true });

    try {
      const rollout = [
        JSON.stringify({
          timestamp: "2026-04-21T00:18:00.000Z",
          type: "session_meta",
          payload: {
            id: "session-rollout-live",
            timestamp: "2026-04-14T14:38:56.092Z",
            cwd: "/Users/test/project-live",
          },
        }),
        JSON.stringify({
          timestamp: "2026-04-21T00:19:00.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Current live resumed session prompt" }],
          },
        }),
      ].join("\n");
      writeFileSync(rolloutPath, rollout, "utf8");

      const rolloutEntries = readRecentTuiSessionRolloutEntries([sessionsRoot]);
      expect(mergeTuiSessionEntries(rolloutEntries)).toEqual([
        {
          sessionId: "session-rollout-live",
          rolloutPath: "sessions/2026/04/21/rollout-2026-04-14T10-38-56-session-rollout-live.jsonl",
          cwd: "/Users/test/project-live",
          displayCwd: "/Users/test/project-live",
          createdAt: "2026-04-14T14:38:56.092Z",
          lastEventAt: "2026-04-21T00:19:00.000Z",
          messageCount: 1,
          lastUserSnippet: "Current live resumed session prompt",
          resumeCommand: "code resume session-rollout-live -C /Users/test/project-live",
        },
      ]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps rollout sessions on real auto-review branches when git branch metadata is present", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "tui-session-rollout-branch-"));
    const codeWorkingRoot = join(tempRoot, ".code", "working");
    const worktree = join(codeWorkingRoot, "project", "branches", "auto-review-candidate");
    mkdirSync(join(worktree, ".git"), { recursive: true });

    try {
      const rollout = [
        JSON.stringify({
          timestamp: "2026-04-21T00:18:00.000Z",
          type: "session_meta",
          payload: {
            id: "session-rollout-real-auto-review",
            timestamp: "2026-04-21T00:17:00.000Z",
            cwd: worktree,
            git: { branch: "auto-review-candidate" },
          },
        }),
      ].join("\n");

      expect(
        parseTuiSessionRollout(
          rollout,
          "sessions/2026/04/21/rollout-session-rollout-real-auto-review.jsonl",
          {
            managedWorkingRoots: [codeWorkingRoot],
          },
        ),
      ).toEqual({
        sessionId: "session-rollout-real-auto-review",
        rolloutPath: "sessions/2026/04/21/rollout-session-rollout-real-auto-review.jsonl",
        cwd: worktree,
        displayCwd: worktree,
        gitProjectRoot: worktree,
        gitBranch: "auto-review-candidate",
        createdAt: "2026-04-21T00:17:00.000Z",
        lastEventAt: "2026-04-21T00:18:00.000Z",
        messageCount: 0,
        resumeCommand: `code resume session-rollout-real-auto-review -C ${worktree}`,
      });
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not cap rollout recovery at 200 files by default", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "tui-session-rollout-many-"));
    const sessionsRoot = join(tempRoot, ".code", "sessions");
    mkdirSync(join(sessionsRoot, "2026", "04", "21"), { recursive: true });

    try {
      for (let index = 0; index < 205; index += 1) {
        const sessionId = `session-rollout-${index.toString().padStart(3, "0")}`;
        const minute = Math.floor(index / 60)
          .toString()
          .padStart(2, "0");
        const second = (index % 60).toString().padStart(2, "0");
        const rolloutPath = join(
          sessionsRoot,
          "2026",
          "04",
          "21",
          `rollout-2026-04-21T00-${minute}-${second}-${sessionId}.jsonl`,
        );
        writeFileSync(
          rolloutPath,
          [
            JSON.stringify({
              timestamp: `2026-04-21T00:${minute}:${second}.000Z`,
              type: "session_meta",
              payload: {
                id: sessionId,
                timestamp: `2026-04-21T00:${minute}:${second}.000Z`,
                cwd: `/Users/test/project-${index}`,
              },
            }),
          ].join("\n"),
          "utf8",
        );
      }

      expect(readRecentTuiSessionRolloutEntries([sessionsRoot])).toHaveLength(205);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("derives stable synthetic review session ids from rollout content", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "tui-session-rollout-review-"));
    const sessionsRoot = join(tempRoot, ".code", "sessions");
    mkdirSync(join(sessionsRoot, "2026", "04", "21"), { recursive: true });

    try {
      writeFileSync(
        join(sessionsRoot, "2026", "04", "21", "rollout-review-session.jsonl"),
        [
          JSON.stringify({
            timestamp: "2026-04-21T00:18:00.000Z",
            type: "session_meta",
            payload: {
              id: "session-rollout-review",
              timestamp: "2026-04-21T00:17:00.000Z",
              cwd: "/Users/test/.code/working/project/branches/auto-review-1234abcd",
            },
          }),
          JSON.stringify({
            timestamp: "2026-04-21T00:19:00.000Z",
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: "<user_action>\n  <context>User initiated a review task. Here's the full review output from reviewer model",
                },
              ],
            },
          }),
        ].join("\n"),
        "utf8",
      );

      expect(readSyntheticReviewSessionIdsFromRollouts([sessionsRoot])).toEqual(
        new Set(["session-rollout-review"]),
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps synthetic review detection when later user messages appear in the same rollout", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "tui-session-rollout-review-stable-"));
    const sessionsRoot = join(tempRoot, ".code", "sessions");
    mkdirSync(join(sessionsRoot, "2026", "04", "21"), { recursive: true });

    try {
      writeFileSync(
        join(sessionsRoot, "2026", "04", "21", "rollout-review-session-follow-up.jsonl"),
        [
          JSON.stringify({
            timestamp: "2026-04-21T00:18:00.000Z",
            type: "session_meta",
            payload: {
              id: "session-rollout-review-follow-up",
              timestamp: "2026-04-21T00:17:00.000Z",
              cwd: "/Users/test/.code/working/project/branches/auto-review-1234abcd",
            },
          }),
          JSON.stringify({
            timestamp: "2026-04-21T00:19:00.000Z",
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: "<user_action>\n  <context>User initiated a review task. Here's the full review output from reviewer model",
                },
              ],
            },
          }),
          JSON.stringify({
            timestamp: "2026-04-21T00:20:00.000Z",
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: "Please apply the second review suggestion only.",
                },
              ],
            },
          }),
        ].join("\n"),
        "utf8",
      );

      expect(readSyntheticReviewSessionIdsFromRollouts([sessionsRoot])).toEqual(
        new Set(["session-rollout-review-follow-up"]),
      );
      expect(
        readRecentTuiSessionRolloutEntries([sessionsRoot], {
          managedWorkingRoots: ["/Users/test/.code/working"],
        }),
      ).toEqual([]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not return rollout entries for stable synthetic review sessions", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "tui-session-rollout-review-filter-"));
    const sessionsRoot = join(tempRoot, ".code", "sessions");
    mkdirSync(join(sessionsRoot, "2026", "04", "21"), { recursive: true });

    try {
      writeFileSync(
        join(sessionsRoot, "2026", "04", "21", "rollout-review-session.jsonl"),
        [
          JSON.stringify({
            timestamp: "2026-04-21T00:18:00.000Z",
            type: "session_meta",
            payload: {
              id: "session-rollout-review",
              timestamp: "2026-04-21T00:17:00.000Z",
              cwd: "/Users/test/.code/working/project/branches/auto-review-1234abcd",
            },
          }),
          JSON.stringify({
            timestamp: "2026-04-21T00:19:00.000Z",
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: "<user_action>\n  <context>User initiated a review task. Here's the full review output from reviewer model",
                },
              ],
            },
          }),
        ].join("\n"),
        "utf8",
      );

      expect(
        readRecentTuiSessionRolloutEntries([sessionsRoot], {
          managedWorkingRoots: ["/Users/test/.code/working"],
        }),
      ).toEqual([]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not drop auto-review catalog rows just because git branch metadata is missing", () => {
    const catalog = [
      JSON.stringify({
        session_id: "session-auto-review-no-branch",
        cwd_real: "/Users/test/.code/working/project/branches/auto-review-1234abcd",
        cwd_display: "/Users/test/.code/working/project/branches/auto-review-1234abcd",
        git_project_root: "/Users/test/.code/working/project/branches/auto-review-1234abcd",
        created_at: "2026-04-20T20:10:00.000Z",
        last_event_at: "2026-04-20T20:15:00.000Z",
        archived: false,
        deleted: false,
      }),
    ].join("\n");

    expect(
      parseTuiSessionCatalog(catalog, undefined, {
        managedWorkingRoots: ["/Users/test/.code/working"],
      }),
    ).toEqual([
      {
        sessionId: "session-auto-review-no-branch",
        cwd: "/Users/test/.code/working/project/branches/auto-review-1234abcd",
        displayCwd: "/Users/test/.code/working/project/branches/auto-review-1234abcd",
        gitProjectRoot: "/Users/test/.code/working/project/branches/auto-review-1234abcd",
        createdAt: "2026-04-20T20:10:00.000Z",
        lastEventAt: "2026-04-20T20:15:00.000Z",
        messageCount: 0,
        resumeCommand:
          "code resume session-auto-review-no-branch -C /Users/test/.code/working/project/branches/auto-review-1234abcd",
      },
    ]);
  });
});
