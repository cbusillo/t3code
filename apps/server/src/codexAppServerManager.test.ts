import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApprovalRequestId, ThreadId } from "@t3tools/contracts";

import {
  buildCodexInitializeParams,
  CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
  CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
  CodexAppServerManager,
  classifyCodexStderrLine,
  isRecoverableThreadResumeError,
  normalizeCodexModelSlug,
  readCodexAccountSnapshot,
  resolveCodexAppServerBinaryPath,
  resolveLegacyRolloutPath,
  resolveCodexModelForAccount,
} from "./codexAppServerManager";

const asThreadId = (value: string): ThreadId => ThreadId.makeUnsafe(value);

function createSendTurnHarness() {
  const manager = new CodexAppServerManager();
  const context = {
    session: {
      provider: "codex",
      status: "ready",
      threadId: "thread_1",
      runtimeMode: "full-access",
      model: "gpt-5.3-codex",
      resumeCursor: { threadId: "thread_1" },
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
    account: {
      type: "unknown",
      planType: null,
      sparkEnabled: true,
    },
  };

  const requireSession = vi
    .spyOn(
      manager as unknown as { requireSession: (sessionId: string) => unknown },
      "requireSession",
    )
    .mockReturnValue(context);
  const sendRequest = vi
    .spyOn(
      manager as unknown as {
        sendRequest: (...args: unknown[]) => Promise<unknown>;
      },
      "sendRequest",
    )
    .mockResolvedValue({
      turn: {
        id: "turn_1",
      },
    });
  const updateSession = vi
    .spyOn(
      manager as unknown as { updateSession: (...args: unknown[]) => void },
      "updateSession",
    )
    .mockImplementation(() => {});

  return { manager, context, requireSession, sendRequest, updateSession };
}

function createThreadControlHarness() {
  const manager = new CodexAppServerManager();
  const context = {
    session: {
      provider: "codex",
      status: "ready",
      threadId: "thread_1",
      runtimeMode: "full-access",
      model: "gpt-5.3-codex",
      resumeCursor: { threadId: "thread_1" },
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
  };

  const requireSession = vi
    .spyOn(
      manager as unknown as { requireSession: (sessionId: string) => unknown },
      "requireSession",
    )
    .mockReturnValue(context);
  const sendRequest = vi.spyOn(
    manager as unknown as {
      sendRequest: (...args: unknown[]) => Promise<unknown>;
    },
    "sendRequest",
  );
  const updateSession = vi
    .spyOn(
      manager as unknown as { updateSession: (...args: unknown[]) => void },
      "updateSession",
    )
    .mockImplementation(() => {});

  return { manager, context, requireSession, sendRequest, updateSession };
}

function createPendingUserInputHarness() {
  const manager = new CodexAppServerManager();
  const context = {
    session: {
      provider: "codex",
      status: "ready",
      threadId: "thread_1",
      runtimeMode: "full-access",
      model: "gpt-5.3-codex",
      resumeCursor: { threadId: "thread_1" },
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
    pendingUserInputs: new Map([
      [
        ApprovalRequestId.makeUnsafe("req-user-input-1"),
        {
          requestId: ApprovalRequestId.makeUnsafe("req-user-input-1"),
          jsonRpcId: 42,
          threadId: asThreadId("thread_1"),
        },
      ],
    ]),
  };

  const requireSession = vi
    .spyOn(
      manager as unknown as { requireSession: (sessionId: string) => unknown },
      "requireSession",
    )
    .mockReturnValue(context);
  const writeMessage = vi
    .spyOn(
      manager as unknown as { writeMessage: (...args: unknown[]) => void },
      "writeMessage",
    )
    .mockImplementation(() => {});
  const emitEvent = vi
    .spyOn(
      manager as unknown as { emitEvent: (...args: unknown[]) => void },
      "emitEvent",
    )
    .mockImplementation(() => {});

  return { manager, context, requireSession, writeMessage, emitEvent };
}

describe("classifyCodexStderrLine", () => {
  it("ignores empty lines", () => {
    expect(classifyCodexStderrLine("   ")).toBeNull();
  });

  it("ignores non-error structured codex logs", () => {
    const line =
      "2026-02-08T04:24:19.241256Z  WARN codex_core::features: unknown feature key in config: skills";
    expect(classifyCodexStderrLine(line)).toBeNull();
  });

  it("ignores known benign rollout path errors", () => {
    const line =
      "\u001b[2m2026-02-08T04:24:20.085687Z\u001b[0m \u001b[31mERROR\u001b[0m \u001b[2mcodex_core::rollout::list\u001b[0m: state db missing rollout path for thread 019c3b6c-46b8-7b70-ad23-82f824d161fb";
    expect(classifyCodexStderrLine(line)).toBeNull();
  });

  it("keeps unknown structured errors", () => {
    const line =
      "2026-02-08T04:24:20.085687Z ERROR codex_core::runtime: unrecoverable failure";
    expect(classifyCodexStderrLine(line)).toEqual({
      message: line,
    });
  });

  it("keeps plain stderr messages", () => {
    const line = "fatal: permission denied";
    expect(classifyCodexStderrLine(line)).toEqual({
      message: line,
    });
  });
});

describe("normalizeCodexModelSlug", () => {
  it("maps 5.3 aliases to gpt-5.3-codex", () => {
    expect(normalizeCodexModelSlug("5.3")).toBe("gpt-5.3-codex");
    expect(normalizeCodexModelSlug("gpt-5.3")).toBe("gpt-5.3-codex");
  });

  it("prefers codex id when model differs", () => {
    expect(normalizeCodexModelSlug("gpt-5.3", "gpt-5.3-codex")).toBe(
      "gpt-5.3-codex",
    );
  });

  it("keeps non-aliased models as-is", () => {
    expect(normalizeCodexModelSlug("gpt-5.2-codex")).toBe("gpt-5.2-codex");
    expect(normalizeCodexModelSlug("gpt-5.2")).toBe("gpt-5.2");
  });
});

describe("isRecoverableThreadResumeError", () => {
  it("matches not-found resume errors", () => {
    expect(
      isRecoverableThreadResumeError(
        new Error("thread/resume failed: thread not found"),
      ),
    ).toBe(true);
  });

  it("ignores non-resume errors", () => {
    expect(
      isRecoverableThreadResumeError(
        new Error("thread/start failed: permission denied"),
      ),
    ).toBe(false);
  });

  it("ignores non-recoverable resume errors", () => {
    expect(
      isRecoverableThreadResumeError(
        new Error("thread/resume failed: timed out waiting for server"),
      ),
    ).toBe(false);
  });
});

describe("readCodexAccountSnapshot", () => {
  it("disables spark for chatgpt plus accounts", () => {
    expect(
      readCodexAccountSnapshot({
        type: "chatgpt",
        email: "plus@example.com",
        planType: "plus",
      }),
    ).toEqual({
      type: "chatgpt",
      planType: "plus",
      sparkEnabled: false,
    });
  });

  it("keeps spark enabled for chatgpt pro accounts", () => {
    expect(
      readCodexAccountSnapshot({
        type: "chatgpt",
        email: "pro@example.com",
        planType: "pro",
      }),
    ).toEqual({
      type: "chatgpt",
      planType: "pro",
      sparkEnabled: true,
    });
  });

  it("keeps spark enabled for api key accounts", () => {
    expect(
      readCodexAccountSnapshot({
        type: "apiKey",
      }),
    ).toEqual({
      type: "apiKey",
      planType: null,
      sparkEnabled: true,
    });
  });
});

describe("resolveCodexModelForAccount", () => {
  it("falls back from spark to default for unsupported chatgpt plans", () => {
    expect(
      resolveCodexModelForAccount("gpt-5.3-codex-spark", {
        type: "chatgpt",
        planType: "plus",
        sparkEnabled: false,
      }),
    ).toBe("gpt-5.3-codex");
  });

  it("keeps spark for supported plans", () => {
    expect(
      resolveCodexModelForAccount("gpt-5.3-codex-spark", {
        type: "chatgpt",
        planType: "pro",
        sparkEnabled: true,
      }),
    ).toBe("gpt-5.3-codex-spark");
  });
});

describe("startSession", () => {
  it("defaults the app-server binary to code", () => {
    expect(resolveCodexAppServerBinaryPath({})).toBe("code");
  });

  it("preserves explicit binary overrides", () => {
    expect(
      resolveCodexAppServerBinaryPath({
        binaryPath: "/opt/homebrew/bin/codex",
      }),
    ).toBe("/opt/homebrew/bin/codex");
  });

  it("enables Codex experimental api capabilities during initialize", () => {
    expect(buildCodexInitializeParams()).toEqual({
      clientInfo: {
        name: "t3code_desktop",
        title: "T3 Code Desktop",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
      },
    });
  });

  it("emits session/startFailed when resolving cwd throws before process launch", async () => {
    const manager = new CodexAppServerManager();
    const events: Array<{ method: string; kind: string; message?: string }> =
      [];
    manager.on("event", (event) => {
      events.push({
        method: event.method,
        kind: event.kind,
        ...(event.message ? { message: event.message } : {}),
      });
    });

    const processCwd = vi.spyOn(process, "cwd").mockImplementation(() => {
      throw new Error("cwd missing");
    });
    try {
      await expect(
        manager.startSession({
          threadId: asThreadId("thread-1"),
          provider: "codex",
          runtimeMode: "full-access",
        }),
      ).rejects.toThrow("cwd missing");
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        method: "session/startFailed",
        kind: "error",
        message: "cwd missing",
      });
    } finally {
      processCwd.mockRestore();
      manager.stopAll();
    }
  });

  it("fails fast with an upgrade message when a codex binary is below the minimum supported version", async () => {
    const manager = new CodexAppServerManager();
    const events: Array<{ method: string; kind: string; message?: string }> =
      [];
    manager.on("event", (event) => {
      events.push({
        method: event.method,
        kind: event.kind,
        ...(event.message ? { message: event.message } : {}),
      });
    });

    const versionCheck = vi
      .spyOn(manager, "assertSupportedCodexCliVersion")
      .mockImplementation(async () => {
        throw new Error(
          "Codex CLI v0.36.0 is too old for T3 Code. Upgrade to v0.37.0 or newer and restart T3 Code.",
        );
      });

    try {
      await expect(
        manager.startSession({
          threadId: asThreadId("thread-1"),
          provider: "codex",
          runtimeMode: "full-access",
          providerOptions: {
            codex: {
              binaryPath: "/opt/homebrew/bin/codex",
            },
          },
        }),
      ).rejects.toThrow(
        "Codex CLI v0.36.0 is too old for T3 Code. Upgrade to v0.37.0 or newer and restart T3 Code.",
      );
      expect(versionCheck).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        {
          method: "session/startFailed",
          kind: "error",
          message:
            "Codex CLI v0.36.0 is too old for T3 Code. Upgrade to v0.37.0 or newer and restart T3 Code.",
        },
      ]);
    } finally {
      versionCheck.mockRestore();
      manager.stopAll();
    }
  });
});

describe("assertSupportedCodexCliVersion", () => {
  it("returns a clear error when the session cwd does not exist", async () => {
    const manager = new CodexAppServerManager();
    const invalidCwd = path.join(
      os.tmpdir(),
      `codex-version-check-missing-${randomUUID()}`,
    );

    await expect(
      manager.assertSupportedCodexCliVersion({
        binaryPath: process.execPath,
        cwd: invalidCwd,
      }),
    ).rejects.toThrow(
      `Cannot start Codex CLI with non-existent working directory: ${invalidCwd}.`,
    );
  });

  it("still reports missing binaries as not installed", async () => {
    const manager = new CodexAppServerManager();
    const validCwd = mkdtempSync(
      path.join(os.tmpdir(), "codex-version-check-"),
    );
    const missingBinaryPath = path.join(
      validCwd,
      `missing-codex-${randomUUID()}`,
    );

    try {
      await expect(
        manager.assertSupportedCodexCliVersion({
          binaryPath: missingBinaryPath,
          cwd: validCwd,
        }),
      ).rejects.toThrow(
        `Codex CLI (${missingBinaryPath}) is not installed or not executable.`,
      );
    } finally {
      rmSync(validCwd, { recursive: true, force: true });
    }
  });
});

describe("sendTurn", () => {
  it("sends text and image user input items to turn/start", async () => {
    const { manager, context, requireSession, sendRequest, updateSession } =
      createSendTurnHarness();

    const result = await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Inspect this image",
      attachments: [
        {
          type: "image",
          url: "data:image/png;base64,AAAA",
        },
      ],
      model: "gpt-5.3",
      serviceTier: "fast",
      effort: "high",
    });

    expect(result).toEqual({
      threadId: "thread_1",
      turnId: "turn_1",
      resumeCursor: { threadId: "thread_1" },
    });
    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      input: [
        {
          type: "text",
          text: "Inspect this image",
          text_elements: [],
        },
        {
          type: "image",
          url: "data:image/png;base64,AAAA",
        },
      ],
      model: "gpt-5.3-codex",
      serviceTier: "fast",
      effort: "high",
    });
    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "running",
      activeTurnId: "turn_1",
      resumeCursor: { threadId: "thread_1" },
    });
  });

  it("supports image-only turns", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      attachments: [
        {
          type: "image",
          url: "data:image/png;base64,BBBB",
        },
      ],
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      input: [
        {
          type: "image",
          url: "data:image/png;base64,BBBB",
        },
      ],
      model: "gpt-5.3-codex",
    });
  });

  it("passes Codex plan mode as a collaboration preset on turn/start", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Plan the work",
      interactionMode: "plan",
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      input: [
        {
          type: "text",
          text: "Plan the work",
          text_elements: [],
        },
      ],
      model: "gpt-5.3-codex",
      collaborationMode: {
        mode: "plan",
        settings: {
          model: "gpt-5.3-codex",
          reasoning_effort: "medium",
          developer_instructions: CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
    });
  });

  it("passes Codex default mode as a collaboration preset on turn/start", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "PLEASE IMPLEMENT THIS PLAN:\n- step 1",
      interactionMode: "default",
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      input: [
        {
          type: "text",
          text: "PLEASE IMPLEMENT THIS PLAN:\n- step 1",
          text_elements: [],
        },
      ],
      model: "gpt-5.3-codex",
      collaborationMode: {
        mode: "default",
        settings: {
          model: "gpt-5.3-codex",
          reasoning_effort: "medium",
          developer_instructions: CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
    });
  });

  it("keeps the session model when interaction mode is set without an explicit model", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    context.session.model = "gpt-5.2-codex";

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Plan this with my current session model",
      interactionMode: "plan",
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      input: [
        {
          type: "text",
          text: "Plan this with my current session model",
          text_elements: [],
        },
      ],
      model: "gpt-5.2-codex",
      collaborationMode: {
        mode: "plan",
        settings: {
          model: "gpt-5.2-codex",
          reasoning_effort: "medium",
          developer_instructions: CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
    });
  });

  it("rejects empty turn input", async () => {
    const { manager } = createSendTurnHarness();

    await expect(
      manager.sendTurn({
        threadId: asThreadId("thread_1"),
      }),
    ).rejects.toThrow("Turn input must include text or attachments.");
  });

  it("does not miss early legacy task_started notifications", async () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: asThreadId("thread_legacy"),
        runtimeMode: "full-access",
        model: "gpt-5.4",
        resumeCursor: { threadId: "conversation_1" },
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      account: {
        type: "unknown",
        planType: null,
        sparkEnabled: true,
      },
      protocolVariant: "code-legacy",
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      legacyTurns: [],
      pendingLegacyTurnStart: undefined,
      nextRequestId: 1,
      stopping: false,
    };

    const requireSession = vi
      .spyOn(
        manager as unknown as {
          requireSession: (sessionId: string) => unknown;
        },
        "requireSession",
      )
      .mockReturnValue(context);
    const emitEvent = vi
      .spyOn(
        manager as unknown as { emitEvent: (...args: unknown[]) => void },
        "emitEvent",
      )
      .mockImplementation(() => {});
    const updateSession = vi
      .spyOn(
        manager as unknown as { updateSession: (...args: unknown[]) => void },
        "updateSession",
      )
      .mockImplementation(() => {});
    const sendRequest = vi
      .spyOn(
        manager as unknown as {
          sendRequest: (...args: unknown[]) => Promise<unknown>;
        },
        "sendRequest",
      )
      .mockImplementation(async () => {
        (
          manager as unknown as {
            handleServerNotification: (
              sessionContext: typeof context,
              notification: { method: string; params?: unknown },
            ) => void;
          }
        ).handleServerNotification(context, {
          method: "codex/event/task_started",
          params: {
            id: "turn_legacy_1",
            msg: {
              type: "task_started",
            },
          },
        });
        return {};
      });

    try {
      const result = await manager.sendTurn({
        threadId: asThreadId("thread_legacy"),
        input: "Reply with exactly: race-free",
      });

      expect(requireSession).toHaveBeenCalledWith("thread_legacy");
      expect(sendRequest).toHaveBeenCalledWith(context, "sendUserTurn", {
        conversationId: "conversation_1",
        items: [
          {
            type: "text",
            data: {
              text: "Reply with exactly: race-free",
              text_elements: [],
            },
          },
        ],
        cwd: process.cwd(),
        approvalPolicy: "never",
        sandboxPolicy: { type: "danger-full-access" },
        model: "gpt-5.4",
        effort: null,
        summary: "auto",
        outputSchema: null,
      });
      expect(result).toEqual({
        threadId: "thread_legacy",
        turnId: "turn_legacy_1",
        resumeCursor: { threadId: "conversation_1" },
      });
      expect(updateSession).toHaveBeenCalledWith(context, {
        status: "running",
        activeTurnId: "turn_legacy_1",
      });
    } finally {
      emitEvent.mockRestore();
    }
  });

  it("does not time out when a legacy turn starts and completes before sendUserTurn resolves", async () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: asThreadId("thread_legacy"),
        runtimeMode: "full-access",
        model: "gpt-5.4",
        resumeCursor: { threadId: "conversation_1" },
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      account: {
        type: "unknown",
        planType: null,
        sparkEnabled: true,
      },
      protocolVariant: "code-legacy",
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      legacyTurns: [],
      pendingLegacyTurnStart: undefined,
      nextRequestId: 1,
      stopping: false,
    };

    const requireSession = vi
      .spyOn(
        manager as unknown as {
          requireSession: (sessionId: string) => unknown;
        },
        "requireSession",
      )
      .mockReturnValue(context);
    const emitEvent = vi
      .spyOn(
        manager as unknown as { emitEvent: (...args: unknown[]) => void },
        "emitEvent",
      )
      .mockImplementation(() => {});
    const sendRequest = vi
      .spyOn(
        manager as unknown as {
          sendRequest: (...args: unknown[]) => Promise<unknown>;
        },
        "sendRequest",
      )
      .mockImplementation(async () => {
        (
          manager as unknown as {
            handleServerNotification: (
              sessionContext: typeof context,
              notification: { method: string; params?: unknown },
            ) => void;
          }
        ).handleServerNotification(context, {
          method: "turn/started",
          params: {
            turn: {
              id: "turn_legacy_fast",
            },
          },
        });
        (
          manager as unknown as {
            handleServerNotification: (
              sessionContext: typeof context,
              notification: { method: string; params?: unknown },
            ) => void;
          }
        ).handleServerNotification(context, {
          method: "turn/completed",
          params: {
            turn: {
              id: "turn_legacy_fast",
              status: "completed",
            },
          },
        });
        return {};
      });

    try {
      const result = await manager.sendTurn({
        threadId: asThreadId("thread_legacy"),
        input: "Reply with exactly: race-free",
      });

      expect(requireSession).toHaveBeenCalledWith("thread_legacy");
      expect(sendRequest).toHaveBeenCalledWith(context, "sendUserTurn", {
        conversationId: "conversation_1",
        items: [
          {
            type: "text",
            data: {
              text: "Reply with exactly: race-free",
              text_elements: [],
            },
          },
        ],
        cwd: process.cwd(),
        approvalPolicy: "never",
        sandboxPolicy: { type: "danger-full-access" },
        model: "gpt-5.4",
        effort: null,
        summary: "auto",
        outputSchema: null,
      });
      expect(result).toEqual({
        threadId: "thread_legacy",
        turnId: "turn_legacy_fast",
        resumeCursor: { threadId: "conversation_1" },
      });
      expect(context.session.status).toBe("ready");
      expect(
        (context.session as { activeTurnId?: string }).activeTurnId,
      ).toBeUndefined();
      expect(context.pendingLegacyTurnStart).toBeUndefined();
    } finally {
      emitEvent.mockRestore();
    }
  });
});

describe("thread checkpoint control", () => {
  it("reads thread turns from thread/read", async () => {
    const { manager, context, requireSession, sendRequest } =
      createThreadControlHarness();
    sendRequest.mockResolvedValue({
      thread: {
        id: "thread_1",
        turns: [
          {
            id: "turn_1",
            items: [
              {
                type: "userMessage",
                content: [{ type: "text", text: "hello" }],
              },
            ],
          },
        ],
      },
    });

    const result = await manager.readThread(asThreadId("thread_1"));

    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(sendRequest).toHaveBeenCalledWith(context, "thread/read", {
      threadId: "thread_1",
      includeTurns: true,
    });
    expect(result).toEqual({
      threadId: "thread_1",
      turns: [
        {
          id: "turn_1",
          items: [
            { type: "userMessage", content: [{ type: "text", text: "hello" }] },
          ],
        },
      ],
    });
  });

  it("reads thread turns from flat thread/read responses", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    sendRequest.mockResolvedValue({
      threadId: "thread_1",
      turns: [
        {
          id: "turn_1",
          items: [
            { type: "userMessage", content: [{ type: "text", text: "hello" }] },
          ],
        },
      ],
    });

    const result = await manager.readThread(asThreadId("thread_1"));

    expect(sendRequest).toHaveBeenCalledWith(context, "thread/read", {
      threadId: "thread_1",
      includeTurns: true,
    });
    expect(result).toEqual({
      threadId: "thread_1",
      turns: [
        {
          id: "turn_1",
          items: [
            { type: "userMessage", content: [{ type: "text", text: "hello" }] },
          ],
        },
      ],
    });
  });

  it("rolls back turns via thread/rollback and resets session running state", async () => {
    const { manager, context, sendRequest, updateSession } =
      createThreadControlHarness();
    sendRequest.mockResolvedValue({
      thread: {
        id: "thread_1",
        turns: [],
      },
    });

    const result = await manager.rollbackThread(asThreadId("thread_1"), 2);

    expect(sendRequest).toHaveBeenCalledWith(context, "thread/rollback", {
      threadId: "thread_1",
      numTurns: 2,
    });
    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "ready",
      activeTurnId: undefined,
    });
    expect(result).toEqual({
      threadId: "thread_1",
      turns: [],
    });
  });
});

describe("legacy resume hydration", () => {
  it("resolves legacy sessions roots to the concrete rollout file", () => {
    const rolloutRoot = mkdtempSync(
      path.join(os.tmpdir(), "code-sessions-root-"),
    );
    const rolloutDir = path.join(rolloutRoot, "2026", "03", "08");
    const rolloutPath = path.join(
      rolloutDir,
      "rollout-2026-03-08T01-18-38-conversation_1.jsonl",
    );

    try {
      mkdirSync(rolloutDir, { recursive: true });
      writeFileSync(rolloutPath, "{}\n", { encoding: "utf8", flag: "wx" });

      expect(
        resolveLegacyRolloutPath({
          rolloutPath: rolloutRoot,
          threadId: "conversation_1",
        }),
      ).toBe(rolloutPath);
    } finally {
      rmSync(rolloutRoot, { recursive: true, force: true });
    }
  });

  it("rebuilds legacy turns from rollout jsonl records", () => {
    const manager = new CodexAppServerManager();
    const rolloutDir = mkdtempSync(path.join(os.tmpdir(), "code-rollout-"));
    const rolloutPath = path.join(rolloutDir, "rollout.jsonl");

    writeFileSync(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: "2026-03-07T19:00:00.000Z",
          type: "session_meta",
          payload: { id: "conversation_1" },
        }),
        JSON.stringify({
          timestamp: "2026-03-07T19:00:01.000Z",
          type: "event",
          payload: { id: "turn_1", msg: { type: "task_started" } },
        }),
        JSON.stringify({
          timestamp: "2026-03-07T19:00:02.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "hello" }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-03-07T19:00:03.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "world" }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-03-07T19:00:04.000Z",
          type: "event_msg",
          payload: { type: "turn_started" },
        }),
        JSON.stringify({
          timestamp: "2026-03-07T19:00:05.000Z",
          type: "turn_context",
          payload: { cwd: "/tmp/project", model: "gpt-5.3-codex" },
        }),
      ].join("\n"),
      "utf8",
    );

    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: asThreadId("thread_1"),
        runtimeMode: "approval-required",
        resumeCursor: {
          threadId: "conversation_1",
          rolloutPath,
        },
        createdAt: "2026-03-07T19:00:00.000Z",
        updatedAt: "2026-03-07T19:00:00.000Z",
      },
      legacyTurns: [],
    };

    try {
      const turns = (
        manager as unknown as {
          readLegacyTurnsFromRolloutPath: (
            sessionContext: typeof context,
            filePath: string,
          ) => Array<{ id: ThreadId; items: unknown[] }>;
        }
      ).readLegacyTurnsFromRolloutPath(context, rolloutPath);

      expect(turns).toHaveLength(2);
      expect(turns[0]?.items).toEqual([
        { id: "turn_1", msg: { type: "task_started" } },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hello" }],
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "world" }],
        },
      ]);
      expect(turns[1]?.items).toEqual([
        { type: "turn_started" },
        { cwd: "/tmp/project", model: "gpt-5.3-codex" },
      ]);
    } finally {
      rmSync(rolloutDir, { recursive: true, force: true });
    }
  });

  it("preserves rolloutPath when legacy thread startup notifications arrive", () => {
    const manager = new CodexAppServerManager();
    const rolloutDir = mkdtempSync(
      path.join(os.tmpdir(), "code-rollout-preserve-"),
    );
    const rolloutPath = path.join(rolloutDir, "rollout.jsonl");
    const emitEvent = vi
      .spyOn(
        manager as unknown as { emitEvent: (...args: unknown[]) => void },
        "emitEvent",
      )
      .mockImplementation(() => {});

    writeFileSync(rolloutPath, "{}\n", "utf8");

    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: asThreadId("thread_1"),
        runtimeMode: "approval-required",
        resumeCursor: {
          threadId: "conversation_1",
          rolloutPath,
        },
        createdAt: "2026-03-07T19:00:00.000Z",
        updatedAt: "2026-03-07T19:00:00.000Z",
      },
      account: {
        type: "unknown",
        planType: null,
        sparkEnabled: true,
      },
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      legacyRolloutPath: rolloutPath,
      legacySubscriptionId: undefined,
      legacyTurns: [],
      pendingLegacyTurnStart: undefined,
      nextRequestId: 1,
      stopping: false,
    };

    try {
      (
        manager as unknown as {
          handleServerNotification: (
            sessionContext: typeof context,
            notification: { method: string; params?: unknown },
          ) => void;
        }
      ).handleServerNotification(context, {
        method: "thread/started",
        params: {
          thread: {
            id: "conversation_2",
          },
        },
      });

      expect(context.session.resumeCursor).toEqual({
        threadId: "conversation_2",
        rolloutPath,
      });
    } finally {
      emitEvent.mockRestore();
      rmSync(rolloutDir, { recursive: true, force: true });
    }
  });

  it("uses the resolved rollout file when resuming a legacy conversation", async () => {
    const manager = new CodexAppServerManager();
    const rolloutRoot = mkdtempSync(
      path.join(os.tmpdir(), "code-resume-root-"),
    );
    const rolloutDir = path.join(rolloutRoot, "2026", "03", "08");
    const rolloutPath = path.join(
      rolloutDir,
      "rollout-2026-03-08T01-18-38-conversation_1.jsonl",
    );

    mkdirSync(rolloutDir, { recursive: true });
    writeFileSync(rolloutPath, "{}\n", { encoding: "utf8", flag: "wx" });

    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: asThreadId("thread_1"),
        runtimeMode: "full-access",
        resumeCursor: {
          threadId: "conversation_1",
          rolloutPath: rolloutRoot,
        },
        createdAt: "2026-03-07T19:00:00.000Z",
        updatedAt: "2026-03-07T19:00:00.000Z",
      },
      account: {
        type: "unknown",
        planType: null,
        sparkEnabled: true,
      },
      protocolVariant: "code-legacy",
      child: undefined,
      output: undefined,
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      legacyRolloutPath: undefined,
      legacySubscriptionId: undefined,
      legacyTurns: [],
      pendingLegacyTurnStart: undefined,
      nextRequestId: 1,
      stopping: false,
    };

    const sendRequest = vi
      .spyOn(
        manager as unknown as {
          sendRequest: (...args: unknown[]) => Promise<unknown>;
        },
        "sendRequest",
      )
      .mockImplementation(async (_sessionContext, method, params) => {
        if (method === "resumeConversation") {
          expect(params).toMatchObject({ path: rolloutPath });
          return { conversationId: "conversation_2", initialMessages: [] };
        }
        if (method === "addConversationListener") {
          return { subscriptionId: "sub_1" };
        }
        throw new Error(`Unexpected request: ${String(method)}`);
      });

    try {
      const result = await (
        manager as unknown as {
          startLegacyConversation: (
            sessionContext: typeof context,
            input: {
              cwd: string;
              model?: string;
              resumeCursor?: unknown;
              runtimeMode: "full-access";
            },
          ) => Promise<{
            threadId: string;
            method: "newConversation" | "resumeConversation";
            rolloutPath: string;
          }>;
        }
      ).startLegacyConversation(context, {
        cwd: process.cwd(),
        resumeCursor: context.session.resumeCursor,
        runtimeMode: "full-access",
      });

      expect(result).toEqual({
        threadId: "conversation_2",
        method: "resumeConversation",
        rolloutPath,
      });
    } finally {
      sendRequest.mockRestore();
      rmSync(rolloutRoot, { recursive: true, force: true });
    }
  });

  it("captures text deltas from legacy codex agent message notifications", () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        provider: "codex",
        status: "running",
        threadId: asThreadId("thread_legacy"),
        runtimeMode: "full-access",
        model: "gpt-5.4",
        resumeCursor: { threadId: "conversation_1" },
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      account: {
        type: "unknown",
        planType: null,
        sparkEnabled: true,
      },
      protocolVariant: "code-legacy",
      child: undefined,
      input: undefined,
      output: { close: () => undefined },
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      legacyTurns: [],
      pendingLegacyTurnStart: undefined,
      nextRequestId: 1,
      stopping: false,
    } as unknown as Parameters<(typeof manager)["handleServerNotification"]>[0];

    const emitEvent = vi
      .spyOn(
        manager as unknown as { emitEvent: (...args: unknown[]) => void },
        "emitEvent",
      )
      .mockImplementation(() => {});

    try {
      (
        manager as unknown as {
          handleServerNotification: (
            sessionContext: typeof context,
            notification: { method: string; params?: unknown },
          ) => void;
        }
      ).handleServerNotification(context, {
        method: "codex/event/agent_message_delta",
        params: {
          id: "turn_legacy_1",
          msg: {
            type: "agent_message_delta",
            turn_id: "turn_legacy_1",
            item_id: "msg_legacy_1",
            delta: "chunk-1",
          },
        },
      });

      expect(emitEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "codex/event/agent_message_delta",
          textDelta: "chunk-1",
        }),
      );
    } finally {
      emitEvent.mockRestore();
    }
  });
});

describe("respondToUserInput", () => {
  it("serializes canonical answers to Codex native answer objects", async () => {
    const { manager, context, requireSession, writeMessage, emitEvent } =
      createPendingUserInputHarness();

    await manager.respondToUserInput(
      asThreadId("thread_1"),
      ApprovalRequestId.makeUnsafe("req-user-input-1"),
      {
        scope: "All request methods",
        compat: "Keep current envelope",
      },
    );

    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 42,
      result: {
        answers: {
          scope: { answers: ["All request methods"] },
          compat: { answers: ["Keep current envelope"] },
        },
      },
    });
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "item/tool/requestUserInput/answered",
        payload: {
          requestId: "req-user-input-1",
          answers: {
            scope: { answers: ["All request methods"] },
            compat: { answers: ["Keep current envelope"] },
          },
        },
      }),
    );
  });

  it("preserves explicit empty multi-select answers", async () => {
    const { manager, context, requireSession, writeMessage, emitEvent } =
      createPendingUserInputHarness();

    await manager.respondToUserInput(
      asThreadId("thread_1"),
      ApprovalRequestId.makeUnsafe("req-user-input-1"),
      {
        scope: [],
      },
    );

    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 42,
      result: {
        answers: {
          scope: { answers: [] },
        },
      },
    });
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "item/tool/requestUserInput/answered",
        payload: {
          requestId: "req-user-input-1",
          answers: {
            scope: { answers: [] },
          },
        },
      }),
    );
  });

  it("tracks file-read approval requests with the correct method", () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        sessionId: "sess_1",
        provider: "codex",
        status: "ready",
        threadId: asThreadId("thread_1"),
        resumeCursor: { threadId: "thread_1" },
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
    };
    type ApprovalRequestContext = {
      session: typeof context.session;
      pendingApprovals: typeof context.pendingApprovals;
      pendingUserInputs: typeof context.pendingUserInputs;
    };

    (
      manager as unknown as {
        handleServerRequest: (
          context: ApprovalRequestContext,
          request: Record<string, unknown>,
        ) => void;
      }
    ).handleServerRequest(context, {
      jsonrpc: "2.0",
      id: 42,
      method: "item/fileRead/requestApproval",
      params: {},
    });

    const request = Array.from(context.pendingApprovals.values())[0];
    expect(request?.requestKind).toBe("file-read");
    expect(request?.method).toBe("item/fileRead/requestApproval");
  });
});

describe.skipIf(!process.env.CODEX_BINARY_PATH)(
  "startSession live Codex resume",
  () => {
    it("keeps prior thread history when resuming with a changed runtime mode", async () => {
      const workspaceDir = mkdtempSync(
        path.join(os.tmpdir(), "codex-live-resume-"),
      );
      writeFileSync(path.join(workspaceDir, "README.md"), "hello\n", "utf8");

      const manager = new CodexAppServerManager();

      try {
        const firstSession = await manager.startSession({
          threadId: asThreadId("thread-live"),
          provider: "codex",
          cwd: workspaceDir,
          runtimeMode: "full-access",
          providerOptions: {
            codex: {
              ...(process.env.CODEX_BINARY_PATH
                ? { binaryPath: process.env.CODEX_BINARY_PATH }
                : {}),
              ...(process.env.CODEX_HOME_PATH
                ? { homePath: process.env.CODEX_HOME_PATH }
                : {}),
            },
          },
        });

        const firstTurn = await manager.sendTurn({
          threadId: firstSession.threadId,
          input: `Reply with exactly the word ALPHA ${randomUUID()}`,
        });

        expect(firstTurn.threadId).toBe(firstSession.threadId);

        await vi.waitFor(
          async () => {
            const snapshot = await manager.readThread(firstSession.threadId);
            expect(snapshot.turns.length).toBeGreaterThan(0);
          },
          { timeout: 120_000, interval: 1_000 },
        );

        const firstSnapshot = await manager.readThread(firstSession.threadId);
        const originalTurnCount = firstSnapshot.turns.length;

        manager.stopSession(firstSession.threadId);

        const resumedSession = await manager.startSession({
          threadId: firstSession.threadId,
          provider: "codex",
          cwd: workspaceDir,
          runtimeMode: "approval-required",
          resumeCursor: firstSession.resumeCursor,
          providerOptions: {
            codex: {
              ...(process.env.CODEX_BINARY_PATH
                ? { binaryPath: process.env.CODEX_BINARY_PATH }
                : {}),
              ...(process.env.CODEX_HOME_PATH
                ? { homePath: process.env.CODEX_HOME_PATH }
                : {}),
            },
          },
        });

        const resumedSnapshotBeforeTurn = await manager.readThread(
          resumedSession.threadId,
        );
        expect(resumedSnapshotBeforeTurn.turns.length).toBeGreaterThanOrEqual(
          originalTurnCount,
        );

        await manager.sendTurn({
          threadId: resumedSession.threadId,
          input: `Reply with exactly the word BETA ${randomUUID()}`,
        });

        await vi.waitFor(
          async () => {
            const snapshot = await manager.readThread(resumedSession.threadId);
            expect(snapshot.turns.length).toBeGreaterThan(originalTurnCount);
          },
          { timeout: 120_000, interval: 1_000 },
        );
      } finally {
        manager.stopAll();
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    }, 180_000);
  },
);
