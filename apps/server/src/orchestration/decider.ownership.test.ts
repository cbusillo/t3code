import {
  ApprovalRequestId,
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent, createEmptyReadModel } from "./projector.ts";

const asApprovalRequestId = (value: string) => ApprovalRequestId.make(value);
const asEventId = (value: string) => EventId.make(value);
const asMessageId = (value: string) => MessageId.make(value);
const asProjectId = (value: string) => ProjectId.make(value);
const asThreadId = (value: string) => ThreadId.make(value);

async function createReadModelWithEveryCodeSession(owner: "web" | "tui" = "tui") {
  const now = new Date().toISOString();
  const initial = createEmptyReadModel(now);
  const withProject = await Effect.runPromise(
    projectEvent(initial, {
      sequence: 1,
      eventId: asEventId("evt-project-create-ownership"),
      aggregateKind: "project",
      aggregateId: asProjectId("project-ownership"),
      type: "project.created",
      occurredAt: now,
      commandId: CommandId.make("cmd-project-create-ownership"),
      causationEventId: null,
      correlationId: CommandId.make("cmd-project-create-ownership"),
      metadata: {},
      payload: {
        projectId: asProjectId("project-ownership"),
        title: "Ownership",
        workspaceRoot: "/tmp/project-ownership",
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
      },
    }),
  );

  const withThread = await Effect.runPromise(
    projectEvent(withProject, {
      sequence: 2,
      eventId: asEventId("evt-thread-create-ownership"),
      aggregateKind: "thread",
      aggregateId: asThreadId("thread-ownership"),
      type: "thread.created",
      occurredAt: now,
      commandId: CommandId.make("cmd-thread-create-ownership"),
      causationEventId: null,
      correlationId: CommandId.make("cmd-thread-create-ownership"),
      metadata: {},
      payload: {
        threadId: asThreadId("thread-ownership"),
        projectId: asProjectId("project-ownership"),
        title: "Ownership thread",
        modelSelection: {
          provider: "everyCode",
          model: "gpt-5.4",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: now,
        updatedAt: now,
      },
    }),
  );

  return Effect.runPromise(
    projectEvent(withThread, {
      sequence: 3,
      eventId: asEventId("evt-thread-session-set-ownership"),
      aggregateKind: "thread",
      aggregateId: asThreadId("thread-ownership"),
      type: "thread.session-set",
      occurredAt: now,
      commandId: CommandId.make("cmd-thread-session-set-ownership"),
      causationEventId: null,
      correlationId: CommandId.make("cmd-thread-session-set-ownership"),
      metadata: {},
      payload: {
        threadId: asThreadId("thread-ownership"),
        session: {
          threadId: asThreadId("thread-ownership"),
          status: "stopped",
          providerName: "everyCode",
          runtimeMode: "full-access",
          ownership: {
            owner,
            tuiResumeCommand:
              "code resume 550e8400-e29b-41d4-a716-446655440000 -C /tmp/project-ownership",
          },
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
      },
    }),
  );
}

describe("decider ownership guard", () => {
  it("rejects web thread commands while an Every Code session is TUI-owned", async () => {
    const readModel = await createReadModelWithEveryCodeSession("tui");
    const now = new Date().toISOString();

    const commands = [
      {
        type: "thread.turn.start" as const,
        commandId: CommandId.make("cmd-turn-start-owned"),
        threadId: asThreadId("thread-ownership"),
        message: {
          messageId: asMessageId("msg-owned"),
          role: "user" as const,
          text: "hello",
          attachments: [],
        },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        createdAt: now,
      },
      {
        type: "thread.turn.interrupt" as const,
        commandId: CommandId.make("cmd-turn-interrupt-owned"),
        threadId: asThreadId("thread-ownership"),
        createdAt: now,
      },
      {
        type: "thread.approval.respond" as const,
        commandId: CommandId.make("cmd-approval-owned"),
        threadId: asThreadId("thread-ownership"),
        requestId: asApprovalRequestId("approval-owned"),
        decision: "accept" as const,
        createdAt: now,
      },
      {
        type: "thread.user-input.respond" as const,
        commandId: CommandId.make("cmd-user-input-owned"),
        threadId: asThreadId("thread-ownership"),
        requestId: asApprovalRequestId("user-input-owned"),
        answers: {},
        createdAt: now,
      },
    ];

    for (const command of commands) {
      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command,
            readModel,
          }),
        ),
      ).rejects.toThrow(/currently owned by the TUI/i);
    }
  });

  it("refreshes the stored TUI resume command when worktree metadata changes", async () => {
    const readModel = await createReadModelWithEveryCodeSession("web");

    const result = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-thread-meta-update-owned"),
          threadId: asThreadId("thread-ownership"),
          branch: "feature/owned",
          worktreePath: "/tmp/project-ownership-worktree",
        },
        readModel,
      }),
    );

    expect(Array.isArray(result)).toBe(true);
    if (!Array.isArray(result)) {
      return;
    }

    const sessionSetEvent = result[1];
    expect(sessionSetEvent?.type).toBe("thread.session-set");
    if (sessionSetEvent?.type !== "thread.session-set") {
      return;
    }

    expect(sessionSetEvent.payload.session.ownership).toEqual({
      owner: "web",
      tuiResumeCommand:
        "code resume 550e8400-e29b-41d4-a716-446655440000 -C /tmp/project-ownership-worktree",
    });
  });

  it("allows passive branch sync while an Every Code session is TUI-owned", async () => {
    const readModel = await createReadModelWithEveryCodeSession("tui");

    const result = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.branch.observed",
          commandId: CommandId.make("cmd-thread-branch-observed-owned"),
          threadId: asThreadId("thread-ownership"),
          branch: "feature/observed",
          worktreePath: null,
        },
        readModel,
      }),
    );

    expect(result).toMatchObject({
      type: "thread.meta-updated",
      payload: {
        threadId: asThreadId("thread-ownership"),
        branch: "feature/observed",
        worktreePath: null,
      },
    });
  });

  it("refreshes the stored TUI resume command when the project workspace root changes", async () => {
    const readModel = await createReadModelWithEveryCodeSession("web");

    const result = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "project.meta.update",
          commandId: CommandId.make("cmd-project-meta-update-owned"),
          projectId: asProjectId("project-ownership"),
          workspaceRoot: "/tmp/project-ownership-new-root",
        },
        readModel,
      }),
    );

    expect(Array.isArray(result)).toBe(true);
    if (!Array.isArray(result)) {
      return;
    }

    const sessionSetEvent = result[1];
    expect(sessionSetEvent?.type).toBe("thread.session-set");
    if (sessionSetEvent?.type !== "thread.session-set") {
      return;
    }

    expect(sessionSetEvent.payload.session.ownership).toEqual({
      owner: "web",
      tuiResumeCommand:
        "code resume 550e8400-e29b-41d4-a716-446655440000 -C /tmp/project-ownership-new-root",
    });
  });
});
