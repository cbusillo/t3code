import { scopeThreadRef } from "@t3tools/client-runtime";
import {
  CheckpointRef,
  DEFAULT_MODEL_BY_PROVIDER,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationShellSnapshot,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
} from "@t3tools/contracts";
import { describe, expect, it } from "vitest";

import {
  applyOrchestrationEvent,
  applyOrchestrationEvents,
  selectEnvironmentState,
  selectProjectsAcrossEnvironments,
  syncServerShellSnapshot,
  syncServerThreadDetail,
  selectThreadByRef,
  selectThreadExistsByRef,
  setThreadBranch,
  selectThreadsAcrossEnvironments,
  type AppState,
  type EnvironmentState,
} from "./store";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE, type Thread } from "./types";

const localEnvironmentId = EnvironmentId.make("environment-local");
const remoteEnvironmentId = EnvironmentId.make("environment-remote");

function withActiveEnvironmentState(
  environmentState: EnvironmentState,
  overrides: Partial<AppState & EnvironmentState> = {},
): AppState {
  const {
    activeEnvironmentId: overrideActiveEnvironmentId,
    environmentStateById: overrideEnvironmentStateById,
    ...environmentOverrides
  } = overrides;
  const activeEnvironmentId = overrideActiveEnvironmentId ?? localEnvironmentId;
  const mergedEnvironmentState = {
    ...environmentState,
    ...environmentOverrides,
  };
  const environmentStateById =
    overrideEnvironmentStateById ??
    (activeEnvironmentId
      ? {
          [activeEnvironmentId]: mergedEnvironmentState,
        }
      : {});

  return {
    activeEnvironmentId,
    environmentStateById,
  };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: ThreadId.make("thread-1"),
    environmentId: localEnvironmentId,
    codexThreadId: null,
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    modelSelection: {
      provider: "codex",
      model: "gpt-5-codex",
    },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    session: null,
    messages: [],
    turnDiffSummaries: [],
    activities: [],
    proposedPlans: [],
    error: null,
    createdAt: "2026-02-13T00:00:00.000Z",
    archivedAt: null,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  };
}

function makeState(thread: Thread): AppState {
  const projectId = ProjectId.make("project-1");
  const project = {
    id: projectId,
    environmentId: thread.environmentId,
    name: "Project",
    cwd: "/tmp/project",
    defaultModelSelection: {
      provider: "codex" as const,
      model: "gpt-5-codex",
    },
    createdAt: "2026-02-13T00:00:00.000Z",
    updatedAt: "2026-02-13T00:00:00.000Z",
    scripts: [],
  };
  const threadIdsByProjectId: EnvironmentState["threadIdsByProjectId"] = {
    [thread.projectId]: [thread.id],
  };
  const environmentState = {
    projectIds: [projectId],
    projectById: {
      [projectId]: project,
    },
    threadIds: [thread.id],
    threadIdsByProjectId,
    threadShellById: {
      [thread.id]: {
        id: thread.id,
        environmentId: thread.environmentId,
        codexThreadId: thread.codexThreadId,
        projectId: thread.projectId,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        error: thread.error,
        createdAt: thread.createdAt,
        archivedAt: thread.archivedAt,
        updatedAt: thread.updatedAt,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
      },
    },
    threadSessionById: {
      [thread.id]: thread.session,
    },
    threadTurnStateById: {
      [thread.id]: {
        latestTurn: thread.latestTurn,
        ...(thread.pendingSourceProposedPlan
          ? { pendingSourceProposedPlan: thread.pendingSourceProposedPlan }
          : {}),
      },
    },
    messageIdsByThreadId: {
      [thread.id]: thread.messages.map((message) => message.id),
    },
    messageByThreadId: {
      [thread.id]: Object.fromEntries(
        thread.messages.map((message) => [message.id, message] as const),
      ) as EnvironmentState["messageByThreadId"][ThreadId],
    },
    activityIdsByThreadId: {
      [thread.id]: thread.activities.map((activity) => activity.id),
    },
    activityByThreadId: {
      [thread.id]: Object.fromEntries(
        thread.activities.map((activity) => [activity.id, activity] as const),
      ) as EnvironmentState["activityByThreadId"][ThreadId],
    },
    proposedPlanIdsByThreadId: {
      [thread.id]: thread.proposedPlans.map((plan) => plan.id),
    },
    proposedPlanByThreadId: {
      [thread.id]: Object.fromEntries(
        thread.proposedPlans.map((plan) => [plan.id, plan] as const),
      ) as EnvironmentState["proposedPlanByThreadId"][ThreadId],
    },
    turnDiffIdsByThreadId: {
      [thread.id]: thread.turnDiffSummaries.map((summary) => summary.turnId),
    },
    turnDiffSummaryByThreadId: {
      [thread.id]: Object.fromEntries(
        thread.turnDiffSummaries.map((summary) => [summary.turnId, summary] as const),
      ) as EnvironmentState["turnDiffSummaryByThreadId"][ThreadId],
    },
    sidebarThreadSummaryById: {},
    bootstrapComplete: true,
  };
  return withActiveEnvironmentState(environmentState, {
    activeEnvironmentId: thread.environmentId,
  });
}

function makeEmptyState(overrides: Partial<AppState & EnvironmentState> = {}): AppState {
  const environmentState: EnvironmentState = {
    projectIds: [],
    projectById: {},
    threadIds: [],
    threadIdsByProjectId: {},
    threadShellById: {},
    threadSessionById: {},
    threadTurnStateById: {},
    messageIdsByThreadId: {},
    messageByThreadId: {},
    activityIdsByThreadId: {},
    activityByThreadId: {},
    proposedPlanIdsByThreadId: {},
    proposedPlanByThreadId: {},
    turnDiffIdsByThreadId: {},
    turnDiffSummaryByThreadId: {},
    sidebarThreadSummaryById: {},
    bootstrapComplete: true,
  };
  return withActiveEnvironmentState(environmentState, overrides);
}

function localEnvironmentStateOf(state: AppState): EnvironmentState {
  return selectEnvironmentState(state, localEnvironmentId);
}

function environmentStateOf(state: AppState, environmentId: EnvironmentId): EnvironmentState {
  return selectEnvironmentState(state, environmentId);
}

function projectsOf(state: AppState) {
  return selectProjectsAcrossEnvironments(state);
}

function threadsOf(state: AppState) {
  return selectThreadsAcrossEnvironments(state);
}

function makeActivity(overrides: {
  id: string;
  kind?: string;
  summary?: string;
  tone?: "info" | "tool" | "approval" | "error";
  payload?: unknown;
  createdAt?: string;
}) {
  return {
    id: EventId.make(overrides.id),
    createdAt: overrides.createdAt ?? "2026-02-13T00:00:00.000Z",
    tone: overrides.tone ?? "info",
    kind: overrides.kind ?? "runtime.info",
    summary: overrides.summary ?? "Activity",
    payload: overrides.payload ?? {},
    turnId: null,
  };
}

function makeOrchestrationThreadFromThread(thread: Thread) {
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    session: thread.session
      ? {
          threadId: thread.id,
          providerName: thread.session.provider,
          status: thread.session.status,
          runtimeMode: thread.runtimeMode,
          activeTurnId: thread.session.activeTurnId,
          lastError: thread.session.lastError ?? null,
          updatedAt: thread.session.updatedAt,
        }
      : null,
    messages: thread.messages.map((message) => ({
      id: message.id,
      role: message.role,
      text: message.text,
      attachments: message.attachments ?? [],
      turnId: message.turnId ?? null,
      streaming: message.streaming,
      createdAt: message.createdAt,
      updatedAt: message.completedAt ?? message.createdAt,
      completedAt: message.completedAt,
    })),
    proposedPlans: thread.proposedPlans,
    createdAt: thread.createdAt,
    archivedAt: thread.archivedAt,
    deletedAt: null,
    updatedAt: thread.updatedAt,
    latestTurn: thread.latestTurn,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    checkpoints: [],
    activities: thread.activities,
  };
}

function makeShellSnapshotFromThread(
  thread: Thread,
  overrides: Partial<OrchestrationShellSnapshot["threads"][number]> = {},
): OrchestrationShellSnapshot {
  const threadUpdatedAt = thread.updatedAt ?? thread.createdAt;

  return {
    snapshotSequence: 1,
    updatedAt: threadUpdatedAt,
    projects: [
      {
        id: thread.projectId,
        title: "Project",
        workspaceRoot: "/tmp/project",
        repositoryIdentity: null,
        defaultModelSelection: thread.modelSelection,
        scripts: [],
        createdAt: "2026-02-13T00:00:00.000Z",
        updatedAt: "2026-02-13T00:00:00.000Z",
      },
    ],
    threads: [
      {
        id: thread.id,
        projectId: thread.projectId,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        latestTurn: thread.latestTurn,
        createdAt: thread.createdAt,
        updatedAt: threadUpdatedAt,
        archivedAt: thread.archivedAt,
        session: thread.session
          ? {
              threadId: thread.id,
              providerName: thread.session.provider,
              status: thread.session.orchestrationStatus,
              runtimeMode: thread.runtimeMode,
              activeTurnId: thread.session.activeTurnId ?? null,
              lastError: thread.session.lastError ?? null,
              updatedAt: thread.session.updatedAt,
            }
          : null,
        latestUserMessageAt: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        hasActionableProposedPlan: false,
        ...overrides,
      },
    ],
  };
}

function makeSidebarSummaryFromThread(
  thread: Thread,
  overrides: Partial<EnvironmentState["sidebarThreadSummaryById"][ThreadId]> = {},
): EnvironmentState["sidebarThreadSummaryById"][ThreadId] {
  return {
    id: thread.id,
    environmentId: thread.environmentId,
    projectId: thread.projectId,
    title: thread.title,
    interactionMode: thread.interactionMode,
    session: thread.session,
    createdAt: thread.createdAt,
    archivedAt: thread.archivedAt,
    updatedAt: thread.updatedAt,
    latestTurn: thread.latestTurn,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  };
}

function makeEvent<T extends OrchestrationEvent["type"]>(
  type: T,
  payload: Extract<OrchestrationEvent, { type: T }>["payload"],
  overrides: Partial<Extract<OrchestrationEvent, { type: T }>> = {},
): Extract<OrchestrationEvent, { type: T }> {
  const sequence = overrides.sequence ?? 1;
  return {
    sequence,
    eventId: EventId.make(`event-${sequence}`),
    aggregateKind: "thread",
    aggregateId:
      "threadId" in payload
        ? payload.threadId
        : "projectId" in payload
          ? payload.projectId
          : ProjectId.make("project-1"),
    occurredAt: "2026-02-27T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type,
    payload,
    ...overrides,
  } as Extract<OrchestrationEvent, { type: T }>;
}

describe("thread selection memoization", () => {
  it("returns stable thread references for repeated reads of the same state", () => {
    const thread = makeThread({
      messages: [
        {
          id: MessageId.make("message-1"),
          role: "user",
          text: "hello",
          createdAt: "2026-02-13T00:01:00.000Z",
          streaming: false,
        },
      ],
      activities: [
        {
          id: EventId.make("activity-1"),
          tone: "info",
          kind: "step",
          summary: "working",
          payload: {},
          turnId: TurnId.make("turn-1"),
          createdAt: "2026-02-13T00:01:30.000Z",
        },
      ],
      proposedPlans: [
        {
          id: "plan-1",
          turnId: null,
          planMarkdown: "plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-02-13T00:02:00.000Z",
          updatedAt: "2026-02-13T00:02:00.000Z",
        },
      ],
      turnDiffSummaries: [
        {
          turnId: TurnId.make("turn-1"),
          completedAt: "2026-02-13T00:03:00.000Z",
          files: [],
        },
      ],
    });
    const state = makeState(thread);
    const ref = scopeThreadRef(thread.environmentId, thread.id);

    const first = selectThreadByRef(state, ref);
    const second = selectThreadByRef(state, ref);

    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(second?.messages).toBe(first?.messages);
    expect(second?.activities).toBe(first?.activities);
    expect(second?.proposedPlans).toBe(first?.proposedPlans);
    expect(second?.turnDiffSummaries).toBe(first?.turnDiffSummaries);
  });

  it("reuses the derived thread when the app state wrapper changes but thread data does not", () => {
    const thread = makeThread({
      messages: [
        {
          id: MessageId.make("message-1"),
          role: "assistant",
          text: "done",
          createdAt: "2026-02-13T00:01:00.000Z",
          streaming: false,
        },
      ],
    });
    const state = makeState(thread);
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const wrappedState: AppState = {
      ...state,
      environmentStateById: { ...state.environmentStateById },
    };

    const first = selectThreadByRef(state, ref);
    const second = selectThreadByRef(wrappedState, ref);

    expect(second).toBe(first);
  });

  it("updates the derived thread when the underlying thread data changes", () => {
    const thread = makeThread();
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const firstState = makeState(thread);
    const secondState = makeState({
      ...thread,
      messages: [
        {
          id: MessageId.make("message-2"),
          role: "user",
          text: "new",
          createdAt: "2026-02-13T00:04:00.000Z",
          streaming: false,
        },
      ],
    });

    const first = selectThreadByRef(firstState, ref);
    const second = selectThreadByRef(secondState, ref);

    expect(second).not.toBe(first);
    expect(second?.messages).toHaveLength(1);
    expect(second?.messages[0]?.text).toBe("new");
  });

  it("checks thread existence without materializing the full thread", () => {
    const thread = makeThread();
    const state = makeState(thread);
    const ref = scopeThreadRef(thread.environmentId, thread.id);

    expect(selectThreadExistsByRef(state, ref)).toBe(true);
    expect(
      selectThreadExistsByRef(
        state,
        scopeThreadRef(thread.environmentId, ThreadId.make("missing")),
      ),
    ).toBe(false);
    expect(selectThreadExistsByRef(state, null)).toBe(false);
  });
});

describe("setThreadBranch", () => {
  it("updates only the scoped thread environment", () => {
    const sharedThreadId = ThreadId.make("thread-shared");
    const localThread = makeThread({
      id: sharedThreadId,
      environmentId: localEnvironmentId,
      branch: "local-branch",
    });
    const remoteThread = makeThread({
      id: sharedThreadId,
      environmentId: remoteEnvironmentId,
      branch: "remote-branch",
    });
    const state: AppState = {
      activeEnvironmentId: localEnvironmentId,
      environmentStateById: {
        [localEnvironmentId]: environmentStateOf(makeState(localThread), localEnvironmentId),
        [remoteEnvironmentId]: environmentStateOf(makeState(remoteThread), remoteEnvironmentId),
      },
    };

    const next = setThreadBranch(
      state,
      scopeThreadRef(remoteEnvironmentId, sharedThreadId),
      "remote-next",
      "/tmp/remote-worktree",
    );

    expect(
      environmentStateOf(next, localEnvironmentId).threadShellById[sharedThreadId]?.branch,
    ).toBe("local-branch");
    expect(
      environmentStateOf(next, remoteEnvironmentId).threadShellById[sharedThreadId]?.branch,
    ).toBe("remote-next");
    expect(
      environmentStateOf(next, remoteEnvironmentId).threadShellById[sharedThreadId]?.worktreePath,
    ).toBe("/tmp/remote-worktree");
  });
});

describe("incremental orchestration updates", () => {
  it("does not mark bootstrap complete for incremental events", () => {
    const state = withActiveEnvironmentState(localEnvironmentStateOf(makeState(makeThread())), {
      bootstrapComplete: false,
    });

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.meta-updated", {
        threadId: ThreadId.make("thread-1"),
        title: "Updated title",
        updatedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );

    expect(localEnvironmentStateOf(next).bootstrapComplete).toBe(false);
  });

  it("preserves state identity for no-op project and thread deletes", () => {
    const thread = makeThread();
    const state = makeState(thread);

    const nextAfterProjectDelete = applyOrchestrationEvent(
      state,
      makeEvent("project.deleted", {
        projectId: ProjectId.make("project-missing"),
        deletedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );
    const nextAfterThreadDelete = applyOrchestrationEvent(
      state,
      makeEvent("thread.deleted", {
        threadId: ThreadId.make("thread-missing"),
        deletedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );

    expect(nextAfterProjectDelete).toBe(state);
    expect(nextAfterThreadDelete).toBe(state);
  });

  it("reuses an existing project row when project.created arrives with a new id for the same cwd", () => {
    const originalProjectId = ProjectId.make("project-1");
    const recreatedProjectId = ProjectId.make("project-2");
    const state: AppState = makeEmptyState({
      projectIds: [originalProjectId],
      projectById: {
        [originalProjectId]: {
          id: originalProjectId,
          environmentId: localEnvironmentId,
          name: "Project",
          cwd: "/tmp/project",
          defaultModelSelection: {
            provider: "codex",
            model: DEFAULT_MODEL_BY_PROVIDER.codex,
          },
          createdAt: "2026-02-27T00:00:00.000Z",
          updatedAt: "2026-02-27T00:00:00.000Z",
          scripts: [],
        },
      },
    });

    const next = applyOrchestrationEvent(
      state,
      makeEvent("project.created", {
        projectId: recreatedProjectId,
        title: "Project Recreated",
        workspaceRoot: "/tmp/project",
        defaultModelSelection: {
          provider: "codex",
          model: DEFAULT_MODEL_BY_PROVIDER.codex,
        },
        scripts: [],
        createdAt: "2026-02-27T00:00:01.000Z",
        updatedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );

    expect(projectsOf(next)).toHaveLength(1);
    expect(projectsOf(next)[0]?.id).toBe(recreatedProjectId);
    expect(projectsOf(next)[0]?.cwd).toBe("/tmp/project");
    expect(projectsOf(next)[0]?.name).toBe("Project Recreated");
    expect(localEnvironmentStateOf(next).projectIds).toEqual([recreatedProjectId]);
    expect(localEnvironmentStateOf(next).projectById[originalProjectId]).toBeUndefined();
    expect(localEnvironmentStateOf(next).projectById[recreatedProjectId]?.id).toBe(
      recreatedProjectId,
    );
  });

  it("removes stale project index entries when thread.created recreates a thread under a new project", () => {
    const originalProjectId = ProjectId.make("project-1");
    const recreatedProjectId = ProjectId.make("project-2");
    const threadId = ThreadId.make("thread-1");
    const thread = makeThread({
      id: threadId,
      projectId: originalProjectId,
    });
    const state = withActiveEnvironmentState(localEnvironmentStateOf(makeState(thread)), {
      projectIds: [originalProjectId, recreatedProjectId],
      projectById: {
        [originalProjectId]: {
          id: originalProjectId,
          environmentId: localEnvironmentId,
          name: "Project 1",
          cwd: "/tmp/project-1",
          defaultModelSelection: {
            provider: "codex",
            model: DEFAULT_MODEL_BY_PROVIDER.codex,
          },
          createdAt: "2026-02-27T00:00:00.000Z",
          updatedAt: "2026-02-27T00:00:00.000Z",
          scripts: [],
        },
        [recreatedProjectId]: {
          id: recreatedProjectId,
          environmentId: localEnvironmentId,
          name: "Project 2",
          cwd: "/tmp/project-2",
          defaultModelSelection: {
            provider: "codex",
            model: DEFAULT_MODEL_BY_PROVIDER.codex,
          },
          createdAt: "2026-02-27T00:00:00.000Z",
          updatedAt: "2026-02-27T00:00:00.000Z",
          scripts: [],
        },
      },
    });

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.created", {
        threadId,
        projectId: recreatedProjectId,
        title: "Recovered thread",
        modelSelection: {
          provider: "codex",
          model: DEFAULT_MODEL_BY_PROVIDER.codex,
        },
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        createdAt: "2026-02-27T00:00:01.000Z",
        updatedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)).toHaveLength(1);
    expect(threadsOf(next)[0]?.projectId).toBe(recreatedProjectId);
    expect(localEnvironmentStateOf(next).threadIdsByProjectId[originalProjectId]).toBeUndefined();
    expect(localEnvironmentStateOf(next).threadIdsByProjectId[recreatedProjectId]).toEqual([
      threadId,
    ]);
  });

  it("updates only the affected thread for message events", () => {
    const thread1 = makeThread({
      id: ThreadId.make("thread-1"),
      messages: [
        {
          id: MessageId.make("message-1"),
          role: "assistant",
          text: "hello",
          turnId: TurnId.make("turn-1"),
          createdAt: "2026-02-27T00:00:00.000Z",
          completedAt: "2026-02-27T00:00:00.000Z",
          streaming: false,
        },
      ],
    });
    const thread2 = makeThread({ id: ThreadId.make("thread-2") });
    const baseState = makeState(thread1);
    const baseEnvironmentState = localEnvironmentStateOf(baseState);
    const state = withActiveEnvironmentState(baseEnvironmentState, {
      threadIds: [thread1.id, thread2.id],
      threadShellById: {
        ...baseEnvironmentState.threadShellById,
        [thread2.id]: {
          id: thread2.id,
          environmentId: thread2.environmentId,
          codexThreadId: thread2.codexThreadId,
          projectId: thread2.projectId,
          title: thread2.title,
          modelSelection: thread2.modelSelection,
          runtimeMode: thread2.runtimeMode,
          interactionMode: thread2.interactionMode,
          error: thread2.error,
          createdAt: thread2.createdAt,
          archivedAt: thread2.archivedAt,
          updatedAt: thread2.updatedAt,
          branch: thread2.branch,
          worktreePath: thread2.worktreePath,
        },
      },
      threadSessionById: {
        ...baseEnvironmentState.threadSessionById,
        [thread2.id]: thread2.session,
      },
      threadTurnStateById: {
        ...baseEnvironmentState.threadTurnStateById,
        [thread2.id]: {
          latestTurn: thread2.latestTurn,
        },
      },
      messageIdsByThreadId: {
        ...baseEnvironmentState.messageIdsByThreadId,
        [thread2.id]: [],
      },
      messageByThreadId: {
        ...baseEnvironmentState.messageByThreadId,
        [thread2.id]: {},
      },
      activityIdsByThreadId: {
        ...baseEnvironmentState.activityIdsByThreadId,
        [thread2.id]: [],
      },
      activityByThreadId: {
        ...baseEnvironmentState.activityByThreadId,
        [thread2.id]: {},
      },
      proposedPlanIdsByThreadId: {
        ...baseEnvironmentState.proposedPlanIdsByThreadId,
        [thread2.id]: [],
      },
      proposedPlanByThreadId: {
        ...baseEnvironmentState.proposedPlanByThreadId,
        [thread2.id]: {},
      },
      turnDiffIdsByThreadId: {
        ...baseEnvironmentState.turnDiffIdsByThreadId,
        [thread2.id]: [],
      },
      turnDiffSummaryByThreadId: {
        ...baseEnvironmentState.turnDiffSummaryByThreadId,
        [thread2.id]: {},
      },
      sidebarThreadSummaryById: {
        ...baseEnvironmentState.sidebarThreadSummaryById,
      },
      threadIdsByProjectId: {
        [thread1.projectId]: [thread1.id, thread2.id],
      },
    });

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.message-sent", {
        threadId: thread1.id,
        messageId: MessageId.make("message-1"),
        role: "assistant",
        text: " world",
        turnId: TurnId.make("turn-1"),
        streaming: true,
        createdAt: "2026-02-27T00:00:01.000Z",
        updatedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.messages[0]?.text).toBe("hello world");
    expect(threadsOf(next)[0]?.latestTurn?.state).toBe("running");
    const nextEnvironmentState = next.environmentStateById[localEnvironmentId];
    const previousEnvironmentState = state.environmentStateById[localEnvironmentId];
    expect(nextEnvironmentState?.threadShellById[thread2.id]).toBe(
      previousEnvironmentState?.threadShellById[thread2.id],
    );
    expect(nextEnvironmentState?.threadSessionById[thread2.id]).toBe(
      previousEnvironmentState?.threadSessionById[thread2.id],
    );
    expect(nextEnvironmentState?.messageIdsByThreadId[thread2.id]).toBe(
      previousEnvironmentState?.messageIdsByThreadId[thread2.id],
    );
    expect(nextEnvironmentState?.messageByThreadId[thread2.id]).toBe(
      previousEnvironmentState?.messageByThreadId[thread2.id],
    );
  });

  it("applies replay batches in sequence and updates session state", () => {
    const thread = makeThread({
      latestTurn: {
        turnId: TurnId.make("turn-1"),
        state: "running",
        requestedAt: "2026-02-27T00:00:00.000Z",
        startedAt: "2026-02-27T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    });
    const state = makeState(thread);

    const next = applyOrchestrationEvents(
      state,
      [
        makeEvent(
          "thread.session-set",
          {
            threadId: thread.id,
            session: {
              threadId: thread.id,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              ownership: {
                owner: "web",
                tuiResumeCommand: null,
              },
              activeTurnId: TurnId.make("turn-1"),
              lastError: null,
              updatedAt: "2026-02-27T00:00:02.000Z",
            },
          },
          { sequence: 2 },
        ),
        makeEvent(
          "thread.message-sent",
          {
            threadId: thread.id,
            messageId: MessageId.make("assistant-1"),
            role: "assistant",
            text: "done",
            turnId: TurnId.make("turn-1"),
            streaming: false,
            createdAt: "2026-02-27T00:00:03.000Z",
            updatedAt: "2026-02-27T00:00:03.000Z",
          },
          { sequence: 3 },
        ),
      ],
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.session?.status).toBe("running");
    expect(threadsOf(next)[0]?.session?.ownership).toEqual({
      owner: "web",
      tuiResumeCommand: null,
    });
    expect(threadsOf(next)[0]?.latestTurn?.state).toBe("completed");
    expect(threadsOf(next)[0]?.messages).toHaveLength(1);
  });

  it("strips managed handoff preambles from visible assistant messages", () => {
    const thread = makeThread({
      messages: [
        {
          id: MessageId.make("assistant-1"),
          role: "assistant",
          text: "Context: compacted handoff\n\n== System Status ==\nmode: owner\n\n",
          turnId: TurnId.make("turn-1"),
          createdAt: "2026-02-27T00:00:00.000Z",
          streaming: true,
        },
      ],
    });
    const state = makeState(thread);

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.message-sent", {
        threadId: thread.id,
        messageId: MessageId.make("assistant-1"),
        role: "assistant",
        text: "Visible answer.",
        turnId: TurnId.make("turn-1"),
        streaming: false,
        createdAt: "2026-02-27T00:00:01.000Z",
        updatedAt: "2026-02-27T00:00:01.000Z",
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.messages[0]?.text).toBe("Visible answer.");
  });

  it("does not regress latestTurn when an older turn diff completes late", () => {
    const state = makeState(
      makeThread({
        latestTurn: {
          turnId: TurnId.make("turn-2"),
          state: "running",
          requestedAt: "2026-02-27T00:00:02.000Z",
          startedAt: "2026-02-27T00:00:03.000Z",
          completedAt: null,
          assistantMessageId: null,
        },
      }),
    );

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.turn-diff-completed", {
        threadId: ThreadId.make("thread-1"),
        turnId: TurnId.make("turn-1"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("checkpoint-1"),
        status: "ready",
        files: [],
        assistantMessageId: MessageId.make("assistant-1"),
        completedAt: "2026-02-27T00:00:04.000Z",
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.turnDiffSummaries).toHaveLength(1);
    expect(threadsOf(next)[0]?.latestTurn).toEqual(threadsOf(state)[0]?.latestTurn);
  });

  it("rebinds live turn diffs to the authoritative assistant message when it arrives later", () => {
    const turnId = TurnId.make("turn-1");
    const state = makeState(
      makeThread({
        latestTurn: {
          turnId,
          state: "completed",
          requestedAt: "2026-02-27T00:00:00.000Z",
          startedAt: "2026-02-27T00:00:00.000Z",
          completedAt: "2026-02-27T00:00:02.000Z",
          assistantMessageId: MessageId.make("assistant:turn-1"),
        },
        turnDiffSummaries: [
          {
            turnId,
            completedAt: "2026-02-27T00:00:02.000Z",
            status: "ready",
            checkpointTurnCount: 1,
            checkpointRef: CheckpointRef.make("checkpoint-1"),
            assistantMessageId: MessageId.make("assistant:turn-1"),
            files: [{ path: "src/app.ts", additions: 1, deletions: 0 }],
          },
        ],
      }),
    );

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.message-sent", {
        threadId: ThreadId.make("thread-1"),
        messageId: MessageId.make("assistant-real"),
        role: "assistant",
        text: "final answer",
        turnId,
        streaming: false,
        createdAt: "2026-02-27T00:00:03.000Z",
        updatedAt: "2026-02-27T00:00:03.000Z",
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.turnDiffSummaries[0]?.assistantMessageId).toBe(
      MessageId.make("assistant-real"),
    );
    expect(threadsOf(next)[0]?.latestTurn?.assistantMessageId).toBe(
      MessageId.make("assistant-real"),
    );
  });

  it("reverts messages, plans, activities, and checkpoints by retained turns", () => {
    const state = makeState(
      makeThread({
        messages: [
          {
            id: MessageId.make("user-1"),
            role: "user",
            text: "first",
            turnId: TurnId.make("turn-1"),
            createdAt: "2026-02-27T00:00:00.000Z",
            completedAt: "2026-02-27T00:00:00.000Z",
            streaming: false,
          },
          {
            id: MessageId.make("assistant-1"),
            role: "assistant",
            text: "first reply",
            turnId: TurnId.make("turn-1"),
            createdAt: "2026-02-27T00:00:01.000Z",
            completedAt: "2026-02-27T00:00:01.000Z",
            streaming: false,
          },
          {
            id: MessageId.make("user-2"),
            role: "user",
            text: "second",
            turnId: TurnId.make("turn-2"),
            createdAt: "2026-02-27T00:00:02.000Z",
            completedAt: "2026-02-27T00:00:02.000Z",
            streaming: false,
          },
        ],
        proposedPlans: [
          {
            id: "plan-1",
            turnId: TurnId.make("turn-1"),
            planMarkdown: "plan 1",
            implementedAt: null,
            implementationThreadId: null,
            createdAt: "2026-02-27T00:00:00.000Z",
            updatedAt: "2026-02-27T00:00:00.000Z",
          },
          {
            id: "plan-2",
            turnId: TurnId.make("turn-2"),
            planMarkdown: "plan 2",
            implementedAt: null,
            implementationThreadId: null,
            createdAt: "2026-02-27T00:00:02.000Z",
            updatedAt: "2026-02-27T00:00:02.000Z",
          },
        ],
        activities: [
          {
            id: EventId.make("activity-1"),
            tone: "info",
            kind: "step",
            summary: "one",
            payload: {},
            turnId: TurnId.make("turn-1"),
            createdAt: "2026-02-27T00:00:00.000Z",
          },
          {
            id: EventId.make("activity-2"),
            tone: "info",
            kind: "step",
            summary: "two",
            payload: {},
            turnId: TurnId.make("turn-2"),
            createdAt: "2026-02-27T00:00:02.000Z",
          },
        ],
        turnDiffSummaries: [
          {
            turnId: TurnId.make("turn-1"),
            completedAt: "2026-02-27T00:00:01.000Z",
            status: "ready",
            checkpointTurnCount: 1,
            checkpointRef: CheckpointRef.make("ref-1"),
            files: [],
          },
          {
            turnId: TurnId.make("turn-2"),
            completedAt: "2026-02-27T00:00:03.000Z",
            status: "ready",
            checkpointTurnCount: 2,
            checkpointRef: CheckpointRef.make("ref-2"),
            files: [],
          },
        ],
      }),
    );

    const next = applyOrchestrationEvent(
      state,
      makeEvent("thread.reverted", {
        threadId: ThreadId.make("thread-1"),
        turnCount: 1,
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.messages.map((message) => message.id)).toEqual([
      "user-1",
      "assistant-1",
    ]);
    expect(threadsOf(next)[0]?.proposedPlans.map((plan) => plan.id)).toEqual(["plan-1"]);
    expect(threadsOf(next)[0]?.activities.map((activity) => activity.id)).toEqual([
      EventId.make("activity-1"),
    ]);
    expect(threadsOf(next)[0]?.turnDiffSummaries.map((summary) => summary.turnId)).toEqual([
      TurnId.make("turn-1"),
    ]);
  });

  it("clears pending source proposed plans after revert before a new session-set event", () => {
    const thread = makeThread({
      latestTurn: {
        turnId: TurnId.make("turn-2"),
        state: "completed",
        requestedAt: "2026-02-27T00:00:02.000Z",
        startedAt: "2026-02-27T00:00:02.000Z",
        completedAt: "2026-02-27T00:00:03.000Z",
        assistantMessageId: MessageId.make("assistant-2"),
        sourceProposedPlan: {
          threadId: ThreadId.make("thread-source"),
          planId: "plan-2" as never,
        },
      },
      pendingSourceProposedPlan: {
        threadId: ThreadId.make("thread-source"),
        planId: "plan-2" as never,
      },
      turnDiffSummaries: [
        {
          turnId: TurnId.make("turn-1"),
          completedAt: "2026-02-27T00:00:01.000Z",
          status: "ready",
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make("ref-1"),
          files: [],
        },
        {
          turnId: TurnId.make("turn-2"),
          completedAt: "2026-02-27T00:00:03.000Z",
          status: "ready",
          checkpointTurnCount: 2,
          checkpointRef: CheckpointRef.make("ref-2"),
          files: [],
        },
      ],
    });
    const reverted = applyOrchestrationEvent(
      makeState(thread),
      makeEvent("thread.reverted", {
        threadId: thread.id,
        turnCount: 1,
      }),
      localEnvironmentId,
    );

    expect(threadsOf(reverted)[0]?.pendingSourceProposedPlan).toBeUndefined();

    const next = applyOrchestrationEvent(
      reverted,
      makeEvent("thread.session-set", {
        threadId: thread.id,
        session: {
          threadId: thread.id,
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: TurnId.make("turn-3"),
          lastError: null,
          updatedAt: "2026-02-27T00:00:04.000Z",
        },
      }),
      localEnvironmentId,
    );

    expect(threadsOf(next)[0]?.latestTurn).toMatchObject({
      turnId: TurnId.make("turn-3"),
      state: "running",
    });
    expect(threadsOf(next)[0]?.latestTurn?.sourceProposedPlan).toBeUndefined();
  });

  it("refreshes sidebar pending approval state from thread detail activities", () => {
    const thread = makeThread({
      activities: [
        makeActivity({
          id: "approval-requested",
          kind: "approval.requested",
          tone: "approval",
          summary: "Command approval requested",
          payload: {
            requestId: "approval-1",
            requestKind: "command",
            requestType: "command_execution_approval",
          },
        }),
        makeActivity({
          id: "approval-resolved",
          kind: "approval.resolved",
          tone: "approval",
          summary: "Approval resolved",
          payload: {
            requestId: "approval-1",
            requestKind: "command",
            requestType: "command_execution_approval",
            decision: "accept",
          },
          createdAt: "2026-02-13T00:00:01.000Z",
        }),
      ],
    });
    const baseState = makeState(thread);
    const state = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: thread.environmentId,
      sidebarThreadSummaryById: {
        [thread.id]: makeSidebarSummaryFromThread(thread, {
          hasPendingApprovals: true,
        }),
      },
    });

    const next = syncServerThreadDetail(
      state,
      makeOrchestrationThreadFromThread(thread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      thread.environmentId,
    );

    expect(
      localEnvironmentStateOf(next).sidebarThreadSummaryById[thread.id]?.hasPendingApprovals,
    ).toBe(false);
  });

  it("does not let an older detail snapshot overwrite a newer sidebar summary", () => {
    const thread = makeThread({
      updatedAt: "2026-02-13T00:00:02.000Z",
      activities: [
        makeActivity({
          id: "approval-requested",
          kind: "approval.requested",
          tone: "approval",
          summary: "Command approval requested",
          payload: {
            requestId: "approval-1",
            requestKind: "command",
            requestType: "command_execution_approval",
          },
        }),
        makeActivity({
          id: "approval-resolved",
          kind: "approval.resolved",
          tone: "approval",
          summary: "Approval resolved",
          payload: {
            requestId: "approval-1",
            requestKind: "command",
            requestType: "command_execution_approval",
            decision: "accept",
          },
          createdAt: "2026-02-13T00:00:01.000Z",
        }),
      ],
    });
    const baseState = makeState(thread);
    const state = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: thread.environmentId,
      sidebarThreadSummaryById: {
        [thread.id]: makeSidebarSummaryFromThread(thread, {
          updatedAt: "2026-02-13T00:00:03.000Z",
          hasPendingApprovals: true,
        }),
      },
    });

    const next = syncServerThreadDetail(
      state,
      makeOrchestrationThreadFromThread(thread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      thread.environmentId,
    );

    expect(
      localEnvironmentStateOf(next).sidebarThreadSummaryById[thread.id]?.hasPendingApprovals,
    ).toBe(true);
    expect(localEnvironmentStateOf(next).sidebarThreadSummaryById[thread.id]?.updatedAt).toBe(
      "2026-02-13T00:00:03.000Z",
    );
  });

  it("ignores stale detail snapshots before mutating thread slices", () => {
    const staleThread = makeThread({
      id: ThreadId.make("thread-stale-detail-body"),
      title: "Older title",
      updatedAt: "2026-02-13T00:00:02.000Z",
      messages: [
        {
          id: MessageId.make("message-old"),
          role: "assistant",
          text: "old body",
          createdAt: "2026-02-13T00:00:01.000Z",
          streaming: false,
        },
      ],
      proposedPlans: [
        {
          id: "plan-old",
          turnId: null,
          planMarkdown: "old plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-02-13T00:00:01.000Z",
          updatedAt: "2026-02-13T00:00:02.000Z",
        },
      ],
    });
    const currentThread = makeThread({
      ...staleThread,
      title: "Newer title",
      updatedAt: "2026-02-13T00:00:03.000Z",
      messages: [
        {
          id: MessageId.make("message-new"),
          role: "assistant",
          text: "new body",
          createdAt: "2026-02-13T00:00:03.000Z",
          streaming: false,
        },
      ],
      proposedPlans: [
        {
          id: "plan-new",
          turnId: null,
          planMarkdown: "new plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-02-13T00:00:03.000Z",
          updatedAt: "2026-02-13T00:00:03.000Z",
        },
      ],
    });
    const baseState = makeState(currentThread);
    const state = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: currentThread.environmentId,
      sidebarThreadSummaryById: {
        [currentThread.id]: makeSidebarSummaryFromThread(currentThread),
      },
    });

    const next = syncServerThreadDetail(
      state,
      makeOrchestrationThreadFromThread(staleThread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      currentThread.environmentId,
    );

    const nextThread = threadsOf(next).find((thread) => thread.id === currentThread.id);
    expect(nextThread?.title).toBe("Newer title");
    expect(nextThread?.messages.map((message) => message.id)).toEqual([
      MessageId.make("message-new"),
    ]);
    expect(nextThread?.proposedPlans.map((plan) => plan.id)).toEqual(["plan-new"]);
    expect(
      localEnvironmentStateOf(next).sidebarThreadSummaryById[currentThread.id]?.updatedAt,
    ).toBe("2026-02-13T00:00:03.000Z");
  });

  it("does not let an older shell snapshot restore stale pending approvals", () => {
    const thread = makeThread({
      updatedAt: "2026-02-13T00:00:02.000Z",
      activities: [
        makeActivity({
          id: "approval-requested",
          kind: "approval.requested",
          tone: "approval",
          summary: "Command approval requested",
          payload: {
            requestId: "approval-1",
            requestKind: "command",
            requestType: "command_execution_approval",
          },
        }),
        makeActivity({
          id: "approval-resolved",
          kind: "approval.resolved",
          tone: "approval",
          summary: "Approval resolved",
          payload: {
            requestId: "approval-1",
            requestKind: "command",
            requestType: "command_execution_approval",
            decision: "accept",
          },
          createdAt: "2026-02-13T00:00:01.000Z",
        }),
      ],
    });
    const baseState = makeState(thread);
    const staleShellState = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: thread.environmentId,
      sidebarThreadSummaryById: {
        [thread.id]: makeSidebarSummaryFromThread(thread, {
          hasPendingApprovals: true,
        }),
      },
    });

    const afterDetail = syncServerThreadDetail(
      staleShellState,
      makeOrchestrationThreadFromThread(thread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      thread.environmentId,
    );
    const afterStaleShellRefresh = syncServerShellSnapshot(
      afterDetail,
      makeShellSnapshotFromThread(
        {
          ...thread,
          updatedAt: "2026-02-13T00:00:01.000Z",
        },
        {
          updatedAt: "2026-02-13T00:00:01.000Z",
          hasPendingApprovals: true,
        },
      ),
      thread.environmentId,
    );

    expect(
      localEnvironmentStateOf(afterStaleShellRefresh).sidebarThreadSummaryById[thread.id]
        ?.hasPendingApprovals,
    ).toBe(false);
    expect(
      localEnvironmentStateOf(afterStaleShellRefresh).sidebarThreadSummaryById[thread.id]?.title,
    ).toBe(thread.title);
  });

  it("does not rewind sidebar metadata when an older shell snapshot arrives", () => {
    const thread = makeThread({
      title: "Current thread title",
      updatedAt: "2026-02-13T00:00:03.000Z",
    });
    const baseState = makeState(thread);
    const state = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: thread.environmentId,
      sidebarThreadSummaryById: {
        [thread.id]: makeSidebarSummaryFromThread(thread),
      },
    });

    const next = syncServerShellSnapshot(
      state,
      makeShellSnapshotFromThread(
        {
          ...thread,
          title: "Older shell title",
          updatedAt: "2026-02-13T00:00:02.000Z",
        },
        {
          title: "Older shell title",
          updatedAt: "2026-02-13T00:00:02.000Z",
        },
      ),
      thread.environmentId,
    );

    expect(localEnvironmentStateOf(next).sidebarThreadSummaryById[thread.id]?.title).toBe(
      "Current thread title",
    );
    expect(localEnvironmentStateOf(next).threadShellById[thread.id]?.title).toBe(
      "Current thread title",
    );
    expect(localEnvironmentStateOf(next).threadIdsByProjectId[thread.projectId]).toEqual([
      thread.id,
    ]);
  });

  it("lets a same-age shell snapshot clear stale sidebar badges", () => {
    const thread = makeThread({
      updatedAt: "2026-02-13T00:00:02.000Z",
      session: {
        provider: "codex",
        status: "ready",
        orchestrationStatus: "ready",
        createdAt: "2026-02-13T00:00:02.000Z",
        updatedAt: "2026-02-13T00:00:02.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-plan"),
        state: "completed",
        requestedAt: "2026-02-13T00:00:00.000Z",
        startedAt: "2026-02-13T00:00:00.000Z",
        completedAt: "2026-02-13T00:00:02.000Z",
        assistantMessageId: null,
      },
      proposedPlans: [
        {
          id: "plan-1",
          turnId: TurnId.make("turn-plan"),
          planMarkdown: "Ship the sidebar fix",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-02-13T00:00:01.000Z",
          updatedAt: "2026-02-13T00:00:02.000Z",
        },
      ],
    });
    const baseState = makeState(thread);
    const staleShellState = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: thread.environmentId,
      sidebarThreadSummaryById: {
        [thread.id]: makeSidebarSummaryFromThread(thread, {
          hasPendingApprovals: true,
        }),
      },
    });

    const afterSameAgeShellRefresh = syncServerShellSnapshot(
      staleShellState,
      makeShellSnapshotFromThread(thread, {
        hasPendingApprovals: false,
      }),
      thread.environmentId,
    );

    expect(
      localEnvironmentStateOf(afterSameAgeShellRefresh).sidebarThreadSummaryById[thread.id]
        ?.hasPendingApprovals,
    ).toBe(false);
  });

  it("preserves a detail-derived plan-ready badge across an equal-age shell refresh", () => {
    const thread = makeThread({
      updatedAt: "2026-02-13T00:00:02.000Z",
      session: {
        provider: "codex",
        status: "ready",
        orchestrationStatus: "ready",
        createdAt: "2026-02-13T00:00:02.000Z",
        updatedAt: "2026-02-13T00:00:02.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-plan"),
        state: "completed",
        requestedAt: "2026-02-13T00:00:00.000Z",
        startedAt: "2026-02-13T00:00:00.000Z",
        completedAt: "2026-02-13T00:00:02.000Z",
        assistantMessageId: null,
      },
      proposedPlans: [
        {
          id: "plan-1",
          turnId: TurnId.make("turn-plan"),
          planMarkdown: "Ship the sidebar fix",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-02-13T00:00:01.000Z",
          updatedAt: "2026-02-13T00:00:02.000Z",
        },
      ],
    });
    const baseState = makeState(thread);
    const detailState = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: thread.environmentId,
      sidebarThreadSummaryById: {
        [thread.id]: makeSidebarSummaryFromThread(thread),
      },
    });

    const afterDetail = syncServerThreadDetail(
      detailState,
      makeOrchestrationThreadFromThread(thread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      thread.environmentId,
    );

    expect(
      localEnvironmentStateOf(afterDetail).sidebarThreadSummaryById[thread.id]
        ?.hasActionableProposedPlan,
    ).toBe(true);

    const afterSameAgeShellRefresh = syncServerShellSnapshot(
      afterDetail,
      makeShellSnapshotFromThread(thread, {
        hasActionableProposedPlan: false,
      }),
      thread.environmentId,
    );

    expect(
      localEnvironmentStateOf(afterSameAgeShellRefresh).sidebarThreadSummaryById[thread.id]
        ?.hasActionableProposedPlan,
    ).toBe(true);
  });

  it("preserves detail-derived approval and input badges across an equal-age shell refresh", () => {
    const thread = makeThread({
      updatedAt: "2026-02-13T00:00:02.000Z",
      activities: [
        makeActivity({
          id: "approval-requested",
          kind: "approval.requested",
          tone: "approval",
          summary: "Command approval requested",
          payload: {
            requestId: "approval-1",
            requestKind: "command",
            requestType: "command_execution_approval",
          },
        }),
        makeActivity({
          id: "user-input-requested",
          kind: "user-input.requested",
          summary: "User input requested",
          payload: {
            requestId: "user-input-1",
            questions: [
              {
                id: "sandbox_mode",
                header: "Sandbox",
                question: "Which mode should be used?",
                options: [
                  {
                    label: "workspace-write",
                    description: "Allow workspace writes only",
                  },
                ],
                multiSelect: false,
              },
            ],
          },
        }),
      ],
    });
    const baseState = makeState(thread);
    const detailState = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: thread.environmentId,
      sidebarThreadSummaryById: {
        [thread.id]: makeSidebarSummaryFromThread(thread),
      },
    });

    const afterDetail = syncServerThreadDetail(
      detailState,
      makeOrchestrationThreadFromThread(thread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      thread.environmentId,
    );

    expect(localEnvironmentStateOf(afterDetail).sidebarThreadSummaryById[thread.id]).toMatchObject({
      hasPendingApprovals: true,
      hasPendingUserInput: true,
    });

    const afterSameAgeShellRefresh = syncServerShellSnapshot(
      afterDetail,
      makeShellSnapshotFromThread(thread, {
        hasPendingApprovals: false,
        hasPendingUserInput: false,
      }),
      thread.environmentId,
    );

    expect(
      localEnvironmentStateOf(afterSameAgeShellRefresh).sidebarThreadSummaryById[thread.id],
    ).toMatchObject({
      hasPendingApprovals: true,
      hasPendingUserInput: true,
    });
  });

  it("lets an equal-age shell refresh clear a stale actionable badge when detail has no evidence", () => {
    const thread = makeThread({
      id: ThreadId.make("thread-shell-clears-actionable"),
      updatedAt: "2026-02-13T00:00:02.000Z",
      session: {
        provider: "codex",
        status: "running",
        orchestrationStatus: "running",
        activeTurnId: TurnId.make("turn-impl"),
        createdAt: "2026-02-13T00:00:02.000Z",
        updatedAt: "2026-02-13T00:00:02.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-impl"),
        state: "running",
        requestedAt: "2026-02-13T00:00:02.000Z",
        startedAt: "2026-02-13T00:00:02.000Z",
        completedAt: null,
        assistantMessageId: null,
        sourceProposedPlan: {
          threadId: ThreadId.make("thread-source-missing-shell-clear"),
          planId: "plan-source",
        },
      },
      proposedPlans: [],
    });
    const baseState = makeState(thread);
    const state = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: thread.environmentId,
      sidebarThreadSummaryById: {
        [thread.id]: makeSidebarSummaryFromThread(thread, {
          hasActionableProposedPlan: true,
        }),
      },
    });

    const next = syncServerShellSnapshot(
      state,
      makeShellSnapshotFromThread(thread, {
        hasActionableProposedPlan: false,
      }),
      thread.environmentId,
    );

    expect(
      localEnvironmentStateOf(next).sidebarThreadSummaryById[thread.id]?.hasActionableProposedPlan,
    ).toBe(false);
  });

  it("rebuilds thread ordering from the shell snapshot order", () => {
    const firstThread = makeThread({
      id: ThreadId.make("thread-order-first"),
      title: "First",
      updatedAt: "2026-02-13T00:00:01.000Z",
    });
    const secondThread = makeThread({
      id: ThreadId.make("thread-order-second"),
      title: "Second",
      updatedAt: "2026-02-13T00:00:02.000Z",
    });
    const initialState = makeEmptyState({
      activeEnvironmentId: localEnvironmentId,
      projectIds: [firstThread.projectId],
      projectById: {
        [firstThread.projectId]: {
          id: firstThread.projectId,
          environmentId: localEnvironmentId,
          name: "Project",
          cwd: "/tmp/project",
          defaultModelSelection: firstThread.modelSelection,
          createdAt: "2026-02-13T00:00:00.000Z",
          updatedAt: "2026-02-13T00:00:00.000Z",
          scripts: [],
        },
      },
      threadIds: [firstThread.id, secondThread.id],
      threadIdsByProjectId: {
        [firstThread.projectId]: [firstThread.id, secondThread.id],
      },
      threadShellById: {
        [firstThread.id]: {
          id: firstThread.id,
          environmentId: firstThread.environmentId,
          codexThreadId: firstThread.codexThreadId,
          projectId: firstThread.projectId,
          title: firstThread.title,
          modelSelection: firstThread.modelSelection,
          runtimeMode: firstThread.runtimeMode,
          interactionMode: firstThread.interactionMode,
          error: firstThread.error,
          createdAt: firstThread.createdAt,
          archivedAt: firstThread.archivedAt,
          updatedAt: firstThread.updatedAt,
          branch: firstThread.branch,
          worktreePath: firstThread.worktreePath,
        },
        [secondThread.id]: {
          id: secondThread.id,
          environmentId: secondThread.environmentId,
          codexThreadId: secondThread.codexThreadId,
          projectId: secondThread.projectId,
          title: secondThread.title,
          modelSelection: secondThread.modelSelection,
          runtimeMode: secondThread.runtimeMode,
          interactionMode: secondThread.interactionMode,
          error: secondThread.error,
          createdAt: secondThread.createdAt,
          archivedAt: secondThread.archivedAt,
          updatedAt: secondThread.updatedAt,
          branch: secondThread.branch,
          worktreePath: secondThread.worktreePath,
        },
      },
      sidebarThreadSummaryById: {
        [firstThread.id]: makeSidebarSummaryFromThread(firstThread),
        [secondThread.id]: makeSidebarSummaryFromThread(secondThread),
      },
    });
    const secondThreadShell = makeShellSnapshotFromThread(secondThread).threads[0]!;
    const firstThreadShell = makeShellSnapshotFromThread(firstThread).threads[0]!;

    const next = syncServerShellSnapshot(
      initialState,
      {
        snapshotSequence: 1,
        updatedAt: "2026-02-13T00:00:02.000Z",
        projects: [
          {
            id: firstThread.projectId,
            title: "Project",
            workspaceRoot: "/tmp/project",
            repositoryIdentity: null,
            defaultModelSelection: firstThread.modelSelection,
            scripts: [],
            createdAt: "2026-02-13T00:00:00.000Z",
            updatedAt: "2026-02-13T00:00:00.000Z",
          },
        ],
        threads: [secondThreadShell, firstThreadShell],
      },
      localEnvironmentId,
    );

    expect(localEnvironmentStateOf(next).threadIds).toEqual([secondThread.id, firstThread.id]);
    expect(localEnvironmentStateOf(next).threadIdsByProjectId[firstThread.projectId]).toEqual([
      secondThread.id,
      firstThread.id,
    ]);
  });

  it("ignores stale shell rows when rebuilding thread ordering", () => {
    const firstThread = makeThread({
      id: ThreadId.make("thread-order-stale-first"),
      title: "First",
      updatedAt: "2026-02-13T00:00:03.000Z",
    });
    const secondThread = makeThread({
      id: ThreadId.make("thread-order-stale-second"),
      title: "Second",
      updatedAt: "2026-02-13T00:00:02.000Z",
    });
    const initialState = makeEmptyState({
      activeEnvironmentId: localEnvironmentId,
      projectIds: [firstThread.projectId],
      projectById: {
        [firstThread.projectId]: {
          id: firstThread.projectId,
          environmentId: localEnvironmentId,
          name: "Project",
          cwd: "/tmp/project",
          defaultModelSelection: firstThread.modelSelection,
          createdAt: "2026-02-13T00:00:00.000Z",
          updatedAt: "2026-02-13T00:00:00.000Z",
          scripts: [],
        },
      },
      threadIds: [firstThread.id, secondThread.id],
      threadIdsByProjectId: {
        [firstThread.projectId]: [firstThread.id, secondThread.id],
      },
      threadShellById: {
        [firstThread.id]: {
          id: firstThread.id,
          environmentId: firstThread.environmentId,
          codexThreadId: firstThread.codexThreadId,
          projectId: firstThread.projectId,
          title: firstThread.title,
          modelSelection: firstThread.modelSelection,
          runtimeMode: firstThread.runtimeMode,
          interactionMode: firstThread.interactionMode,
          error: firstThread.error,
          createdAt: firstThread.createdAt,
          archivedAt: firstThread.archivedAt,
          updatedAt: firstThread.updatedAt,
          branch: firstThread.branch,
          worktreePath: firstThread.worktreePath,
        },
        [secondThread.id]: {
          id: secondThread.id,
          environmentId: secondThread.environmentId,
          codexThreadId: secondThread.codexThreadId,
          projectId: secondThread.projectId,
          title: secondThread.title,
          modelSelection: secondThread.modelSelection,
          runtimeMode: secondThread.runtimeMode,
          interactionMode: secondThread.interactionMode,
          error: secondThread.error,
          createdAt: secondThread.createdAt,
          archivedAt: secondThread.archivedAt,
          updatedAt: secondThread.updatedAt,
          branch: secondThread.branch,
          worktreePath: secondThread.worktreePath,
        },
      },
      sidebarThreadSummaryById: {
        [firstThread.id]: makeSidebarSummaryFromThread(firstThread),
        [secondThread.id]: makeSidebarSummaryFromThread(secondThread),
      },
    });
    const staleFirstThreadShell = {
      ...makeShellSnapshotFromThread(firstThread).threads[0]!,
      updatedAt: "2026-02-13T00:00:01.000Z",
    };
    const secondThreadShell = makeShellSnapshotFromThread(secondThread).threads[0]!;

    const next = syncServerShellSnapshot(
      initialState,
      {
        snapshotSequence: 1,
        updatedAt: "2026-02-13T00:00:02.000Z",
        projects: [
          {
            id: firstThread.projectId,
            title: "Project",
            workspaceRoot: "/tmp/project",
            repositoryIdentity: null,
            defaultModelSelection: firstThread.modelSelection,
            scripts: [],
            createdAt: "2026-02-13T00:00:00.000Z",
            updatedAt: "2026-02-13T00:00:00.000Z",
          },
        ],
        threads: [secondThreadShell, staleFirstThreadShell],
      },
      localEnvironmentId,
    );

    expect(localEnvironmentStateOf(next).threadIds).toEqual([secondThread.id, firstThread.id]);
    expect(localEnvironmentStateOf(next).threadIdsByProjectId[firstThread.projectId]).toEqual([
      secondThread.id,
      firstThread.id,
    ]);
  });

  it("resolves actionable plan badges from source plans on other threads", () => {
    const sourceThread = makeThread({
      id: ThreadId.make("thread-source"),
      proposedPlans: [
        {
          id: "plan-source",
          turnId: TurnId.make("turn-source"),
          planMarkdown: "Use the source thread plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-02-13T00:00:00.000Z",
          updatedAt: "2026-02-13T00:00:01.000Z",
        },
      ],
    });
    const targetThread = makeThread({
      id: ThreadId.make("thread-target"),
      updatedAt: "2026-02-13T00:00:02.000Z",
      session: {
        provider: "codex",
        status: "running",
        orchestrationStatus: "running",
        activeTurnId: TurnId.make("turn-impl"),
        createdAt: "2026-02-13T00:00:02.000Z",
        updatedAt: "2026-02-13T00:00:02.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-impl"),
        state: "running",
        requestedAt: "2026-02-13T00:00:02.000Z",
        startedAt: "2026-02-13T00:00:02.000Z",
        completedAt: null,
        assistantMessageId: null,
        sourceProposedPlan: {
          threadId: sourceThread.id,
          planId: "plan-source",
        },
      },
      proposedPlans: [],
    });
    const baseState = makeState(sourceThread);
    const state = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: targetThread.environmentId,
      sidebarThreadSummaryById: {
        ...localEnvironmentStateOf(baseState).sidebarThreadSummaryById,
        [targetThread.id]: makeSidebarSummaryFromThread(targetThread),
      },
    });

    const next = syncServerThreadDetail(
      state,
      makeOrchestrationThreadFromThread(targetThread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      targetThread.environmentId,
    );

    expect(
      localEnvironmentStateOf(next).sidebarThreadSummaryById[targetThread.id]
        ?.hasActionableProposedPlan,
    ).toBe(true);
  });

  it("falls back to local proposed plans when source thread detail is missing", () => {
    const targetThread = makeThread({
      id: ThreadId.make("thread-target-missing-source"),
      updatedAt: "2026-02-13T00:00:02.000Z",
      session: {
        provider: "codex",
        status: "running",
        orchestrationStatus: "running",
        activeTurnId: TurnId.make("turn-impl"),
        createdAt: "2026-02-13T00:00:02.000Z",
        updatedAt: "2026-02-13T00:00:02.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-impl"),
        state: "running",
        requestedAt: "2026-02-13T00:00:02.000Z",
        startedAt: "2026-02-13T00:00:02.000Z",
        completedAt: null,
        assistantMessageId: null,
        sourceProposedPlan: {
          threadId: ThreadId.make("thread-source-missing"),
          planId: "plan-source",
        },
      },
      proposedPlans: [
        {
          id: "plan-local",
          turnId: TurnId.make("turn-impl"),
          planMarkdown: "Use the local fallback plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-02-13T00:00:01.000Z",
          updatedAt: "2026-02-13T00:00:02.000Z",
        },
      ],
    });
    const baseState = makeState(targetThread);
    const state = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: targetThread.environmentId,
      sidebarThreadSummaryById: {
        [targetThread.id]: makeSidebarSummaryFromThread(targetThread),
      },
    });

    const next = syncServerThreadDetail(
      state,
      makeOrchestrationThreadFromThread(targetThread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      targetThread.environmentId,
    );

    expect(
      localEnvironmentStateOf(next).sidebarThreadSummaryById[targetThread.id]
        ?.hasActionableProposedPlan,
    ).toBe(true);
  });

  it("defers clearing a cross-thread plan-ready badge until the source plan is loaded", () => {
    const targetThread = makeThread({
      id: ThreadId.make("thread-target-deferred-source"),
      updatedAt: "2026-02-13T00:00:02.000Z",
      session: {
        provider: "codex",
        status: "running",
        orchestrationStatus: "running",
        activeTurnId: TurnId.make("turn-impl"),
        createdAt: "2026-02-13T00:00:02.000Z",
        updatedAt: "2026-02-13T00:00:02.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-impl"),
        state: "running",
        requestedAt: "2026-02-13T00:00:02.000Z",
        startedAt: "2026-02-13T00:00:02.000Z",
        completedAt: null,
        assistantMessageId: null,
        sourceProposedPlan: {
          threadId: ThreadId.make("thread-source-deferred"),
          planId: "plan-source",
        },
      },
      proposedPlans: [],
    });
    const baseState = makeState(targetThread);
    const state = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: targetThread.environmentId,
      sidebarThreadSummaryById: {
        [targetThread.id]: makeSidebarSummaryFromThread(targetThread, {
          hasActionableProposedPlan: true,
        }),
      },
    });

    const next = syncServerThreadDetail(
      state,
      makeOrchestrationThreadFromThread(targetThread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      targetThread.environmentId,
    );

    expect(
      localEnvironmentStateOf(next).sidebarThreadSummaryById[targetThread.id]
        ?.hasActionableProposedPlan,
    ).toBe(true);
  });

  it("defers clearing when the source thread is present only via shell state", () => {
    const sourceThread = makeThread({
      id: ThreadId.make("thread-source-shell-only"),
      updatedAt: "2026-02-13T00:00:01.000Z",
    });
    const targetThread = makeThread({
      id: ThreadId.make("thread-target-shell-only-source"),
      updatedAt: "2026-02-13T00:00:02.000Z",
      session: {
        provider: "codex",
        status: "running",
        orchestrationStatus: "running",
        activeTurnId: TurnId.make("turn-impl"),
        createdAt: "2026-02-13T00:00:02.000Z",
        updatedAt: "2026-02-13T00:00:02.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-impl"),
        state: "running",
        requestedAt: "2026-02-13T00:00:02.000Z",
        startedAt: "2026-02-13T00:00:02.000Z",
        completedAt: null,
        assistantMessageId: null,
        sourceProposedPlan: {
          threadId: sourceThread.id,
          planId: "plan-source",
        },
      },
      proposedPlans: [],
    });
    const baseState = makeState(targetThread);
    const previousEnvironmentState = localEnvironmentStateOf(baseState);
    const state = withActiveEnvironmentState(previousEnvironmentState, {
      activeEnvironmentId: targetThread.environmentId,
      threadIds: [...previousEnvironmentState.threadIds, sourceThread.id],
      threadIdsByProjectId: {
        ...previousEnvironmentState.threadIdsByProjectId,
        [targetThread.projectId]: [targetThread.id, sourceThread.id],
      },
      threadShellById: {
        ...previousEnvironmentState.threadShellById,
        [sourceThread.id]: {
          id: sourceThread.id,
          environmentId: sourceThread.environmentId,
          codexThreadId: sourceThread.codexThreadId,
          projectId: sourceThread.projectId,
          title: sourceThread.title,
          modelSelection: sourceThread.modelSelection,
          runtimeMode: sourceThread.runtimeMode,
          interactionMode: sourceThread.interactionMode,
          error: sourceThread.error,
          createdAt: sourceThread.createdAt,
          archivedAt: sourceThread.archivedAt,
          updatedAt: sourceThread.updatedAt,
          branch: sourceThread.branch,
          worktreePath: sourceThread.worktreePath,
        },
      },
      threadSessionById: {
        ...previousEnvironmentState.threadSessionById,
        [sourceThread.id]: sourceThread.session,
      },
      threadTurnStateById: {
        ...previousEnvironmentState.threadTurnStateById,
        [sourceThread.id]: {
          latestTurn: sourceThread.latestTurn,
        },
      },
      sidebarThreadSummaryById: {
        [targetThread.id]: makeSidebarSummaryFromThread(targetThread, {
          hasActionableProposedPlan: true,
        }),
        [sourceThread.id]: makeSidebarSummaryFromThread(sourceThread),
      },
    });

    const next = syncServerThreadDetail(
      state,
      makeOrchestrationThreadFromThread(targetThread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      targetThread.environmentId,
    );

    expect(
      localEnvironmentStateOf(next).sidebarThreadSummaryById[targetThread.id]
        ?.hasActionableProposedPlan,
    ).toBe(true);
  });

  it("refreshes dependent plan badges when the source thread later loads", () => {
    const targetThread = makeThread({
      id: ThreadId.make("thread-target-source-later"),
      updatedAt: "2026-02-13T00:00:02.000Z",
      session: {
        provider: "codex",
        status: "running",
        orchestrationStatus: "running",
        activeTurnId: TurnId.make("turn-impl"),
        createdAt: "2026-02-13T00:00:02.000Z",
        updatedAt: "2026-02-13T00:00:02.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-impl"),
        state: "running",
        requestedAt: "2026-02-13T00:00:02.000Z",
        startedAt: "2026-02-13T00:00:02.000Z",
        completedAt: null,
        assistantMessageId: null,
        sourceProposedPlan: {
          threadId: ThreadId.make("thread-source-later"),
          planId: "plan-source",
        },
      },
      proposedPlans: [],
    });
    const sourceThread = makeThread({
      id: ThreadId.make("thread-source-later"),
      updatedAt: "2026-02-13T00:00:03.000Z",
      proposedPlans: [
        {
          id: "plan-source",
          turnId: TurnId.make("turn-source"),
          planMarkdown: "Use the source thread plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-02-13T00:00:01.000Z",
          updatedAt: "2026-02-13T00:00:03.000Z",
        },
      ],
    });
    const baseState = makeState(targetThread);
    const state = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: targetThread.environmentId,
      sidebarThreadSummaryById: {
        [targetThread.id]: makeSidebarSummaryFromThread(targetThread),
      },
    });

    const afterTargetDetail = syncServerThreadDetail(
      state,
      makeOrchestrationThreadFromThread(targetThread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      targetThread.environmentId,
    );

    expect(
      localEnvironmentStateOf(afterTargetDetail).sidebarThreadSummaryById[targetThread.id]
        ?.hasActionableProposedPlan,
    ).toBe(false);

    const afterSourceDetail = syncServerThreadDetail(
      afterTargetDetail,
      makeOrchestrationThreadFromThread(sourceThread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      sourceThread.environmentId,
    );

    expect(
      localEnvironmentStateOf(afterSourceDetail).sidebarThreadSummaryById[targetThread.id]
        ?.hasActionableProposedPlan,
    ).toBe(true);
  });

  it("invalidates dependent plan badges when the source thread disappears in a shell snapshot", () => {
    const targetThread = makeThread({
      id: ThreadId.make("thread-target-source-removed"),
      updatedAt: "2026-02-13T00:00:02.000Z",
      session: {
        provider: "codex",
        status: "running",
        orchestrationStatus: "running",
        activeTurnId: TurnId.make("turn-impl"),
        createdAt: "2026-02-13T00:00:02.000Z",
        updatedAt: "2026-02-13T00:00:02.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-impl"),
        state: "running",
        requestedAt: "2026-02-13T00:00:02.000Z",
        startedAt: "2026-02-13T00:00:02.000Z",
        completedAt: null,
        assistantMessageId: null,
        sourceProposedPlan: {
          threadId: ThreadId.make("thread-source-removed"),
          planId: "plan-source",
        },
      },
      proposedPlans: [],
    });
    const sourceThread = makeThread({
      id: ThreadId.make("thread-source-removed"),
      updatedAt: "2026-02-13T00:00:03.000Z",
      proposedPlans: [
        {
          id: "plan-source",
          turnId: TurnId.make("turn-source"),
          planMarkdown: "Use the source thread plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-02-13T00:00:01.000Z",
          updatedAt: "2026-02-13T00:00:03.000Z",
        },
      ],
    });
    const baseState = makeState(sourceThread);
    const state = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: targetThread.environmentId,
      sidebarThreadSummaryById: {
        ...localEnvironmentStateOf(baseState).sidebarThreadSummaryById,
        [targetThread.id]: makeSidebarSummaryFromThread(targetThread),
      },
    });

    const afterTargetDetail = syncServerThreadDetail(
      state,
      makeOrchestrationThreadFromThread(targetThread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      targetThread.environmentId,
    );

    expect(
      localEnvironmentStateOf(afterTargetDetail).sidebarThreadSummaryById[targetThread.id]
        ?.hasActionableProposedPlan,
    ).toBe(true);

    const afterSourceRemoval = syncServerShellSnapshot(
      afterTargetDetail,
      makeShellSnapshotFromThread(targetThread, {
        hasActionableProposedPlan: true,
      }),
      targetThread.environmentId,
    );

    expect(
      localEnvironmentStateOf(afterSourceRemoval).sidebarThreadSummaryById[targetThread.id]
        ?.hasActionableProposedPlan,
    ).toBe(false);
  });

  it("clears a cross-thread plan badge when the source thread is loaded but the referenced plan is gone", () => {
    const sourceThread = makeThread({
      id: ThreadId.make("thread-source-pruned-plan"),
      updatedAt: "2026-02-13T00:00:03.000Z",
      proposedPlans: [
        {
          id: "plan-source",
          turnId: TurnId.make("turn-source"),
          planMarkdown: "Use the source thread plan",
          implementedAt: null,
          implementationThreadId: null,
          createdAt: "2026-02-13T00:00:01.000Z",
          updatedAt: "2026-02-13T00:00:03.000Z",
        },
      ],
    });
    const targetThread = makeThread({
      id: ThreadId.make("thread-target-pruned-plan"),
      updatedAt: "2026-02-13T00:00:02.000Z",
      session: {
        provider: "codex",
        status: "running",
        orchestrationStatus: "running",
        activeTurnId: TurnId.make("turn-impl"),
        createdAt: "2026-02-13T00:00:02.000Z",
        updatedAt: "2026-02-13T00:00:02.000Z",
      },
      latestTurn: {
        turnId: TurnId.make("turn-impl"),
        state: "running",
        requestedAt: "2026-02-13T00:00:02.000Z",
        startedAt: "2026-02-13T00:00:02.000Z",
        completedAt: null,
        assistantMessageId: null,
        sourceProposedPlan: {
          threadId: sourceThread.id,
          planId: "plan-source",
        },
      },
      proposedPlans: [],
    });
    const baseState = makeState(sourceThread);
    const state = withActiveEnvironmentState(localEnvironmentStateOf(baseState), {
      activeEnvironmentId: targetThread.environmentId,
      sidebarThreadSummaryById: {
        ...localEnvironmentStateOf(baseState).sidebarThreadSummaryById,
        [targetThread.id]: makeSidebarSummaryFromThread(targetThread),
      },
    });

    const afterTargetDetail = syncServerThreadDetail(
      state,
      makeOrchestrationThreadFromThread(targetThread) as unknown as Parameters<
        typeof syncServerThreadDetail
      >[1],
      targetThread.environmentId,
    );

    expect(
      localEnvironmentStateOf(afterTargetDetail).sidebarThreadSummaryById[targetThread.id]
        ?.hasActionableProposedPlan,
    ).toBe(true);

    const afterSourcePrune = syncServerThreadDetail(
      afterTargetDetail,
      makeOrchestrationThreadFromThread({
        ...sourceThread,
        proposedPlans: [],
      }) as unknown as Parameters<typeof syncServerThreadDetail>[1],
      sourceThread.environmentId,
    );

    expect(
      localEnvironmentStateOf(afterSourcePrune).sidebarThreadSummaryById[targetThread.id]
        ?.hasActionableProposedPlan,
    ).toBe(false);
  });
});
