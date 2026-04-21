import assert from "node:assert/strict";

import { ApprovalRequestId, ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, it } from "@effect/vitest";
import { expect, vi } from "vitest";

import { Effect, Fiber, Layer, Stream } from "effect";

import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";

const mockAppServer = vi.hoisted(() => ({
  handlers: [] as Array<(client: any, method: string, params: unknown) => Promise<unknown>>,
  instances: [] as any[],
  nextUuid: 1,
  reset() {
    this.handlers.length = 0;
    this.instances.length = 0;
    this.nextUuid = 1;
  },
}));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomUUID: () => `uuid-${mockAppServer.nextUuid++}`,
  };
});

vi.mock("../appServerClient.ts", async () => {
  const { EventEmitter } = await import("node:events");

  class MockedAppServerClient extends EventEmitter {
    readonly requests: Array<{ method: string; params: unknown }> = [];
    readonly notifications: Array<{ method: string; params: unknown }> = [];
    readonly responses: Array<{ id: string | number; response: unknown }> = [];
    readonly closeCalls: string[] = [];
    readonly config: unknown;
    readonly requestHandler = mockAppServer.handlers.shift() ?? (async () => undefined);
    closed = false;

    async request(method: string, params: unknown): Promise<unknown> {
      this.requests.push({ method, params });
      return this.requestHandler(this as never, method, params);
    }

    notify(method: string, params?: unknown): void {
      this.notifications.push({ method, params });
    }

    respond(id: string | number, response: unknown): void {
      this.responses.push({ id, response });
    }

    close(reason = "Mock app-server closed."): void {
      this.closeCalls.push(reason);
      this.closed = true;
    }

    constructor(config?: unknown) {
      super();
      this.config = config;
      mockAppServer.instances.push(this as never);
    }
  }

  return {
    AppServerClient: MockedAppServerClient,
    buildAppServerInitializeParams: () => ({
      clientInfo: {
        name: "t3code_desktop",
        title: "T3 Code Desktop",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
      },
    }),
  };
});

import { EveryCodeAdapter } from "../Services/EveryCodeAdapter.ts";
import { makeEveryCodeAdapterLive } from "./EveryCodeAdapter.ts";

const asThreadId = (value: string): ThreadId => ThreadId.make(value);
const sleep = (ms: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

const testLayer = it.layer(
  makeEveryCodeAdapterLive().pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-every-code-adapter-" })),
    Layer.provideMerge(
      ServerSettingsService.layerTest({
        providers: {
          everyCode: {
            enabled: true,
            binaryPath: "code",
          },
        },
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  ),
);

afterEach(() => {
  mockAppServer.reset();
});

function enqueueHappyPathSession() {
  mockAppServer.handlers.push(async (_client, method, _params) => {
    switch (method) {
      case "initialize":
        return {};
      case "newConversation":
        return {
          conversationId: "conv-1",
          model: "gpt-5.4",
          rolloutPath: "/tmp/every-code-rollout.jsonl",
        };
      case "addConversationListener":
        return {
          subscriptionId: "sub-1",
        };
      case "sendUserTurn":
        return {};
      case "interruptConversation":
        return {
          abortReason: "interrupted",
        };
      default:
        throw new Error(`Unexpected mock request: ${method}`);
    }
  });
}

testLayer("EveryCodeAdapterLive", (it) => {
  it.effect("updates native thread ownership through the app-server API", () =>
    Effect.gen(function* () {
      mockAppServer.handlers.push(async (_client, method, params) => {
        switch (method) {
          case "initialize":
            return {};
          case "thread/ownership/set":
            expect(params).toEqual({
              threadId: "conv-ownership",
              owner: "tui",
            });
            return {
              thread: {
                ownership: {
                  owner: "tui",
                  tuiResumeCommand: "code resume conv-ownership",
                },
              },
            };
          default:
            throw new Error(`Unexpected mock request: ${method}`);
        }
      });

      const adapter = yield* EveryCodeAdapter;
      const ownership = yield* adapter.setThreadOwnership({
        threadId: asThreadId("thread-ownership"),
        conversationId: "conv-ownership",
        owner: "tui",
      });

      expect(ownership).toEqual({
        owner: "tui",
        tuiResumeCommand: "code resume conv-ownership",
      });
    }),
  );

  it.effect("launches a cold ownership update client in the provided workspace cwd", () =>
    Effect.gen(function* () {
      mockAppServer.handlers.push(async (_client, method, _params) => {
        switch (method) {
          case "initialize":
            return {};
          case "thread/ownership/set":
            return {
              thread: {
                ownership: {
                  owner: "web",
                  tuiResumeCommand: "code resume conv-ownership",
                },
              },
            };
          default:
            throw new Error(`Unexpected mock request: ${method}`);
        }
      });

      const adapter = yield* EveryCodeAdapter;
      yield* adapter.setThreadOwnership({
        threadId: asThreadId("thread-ownership"),
        conversationId: "conv-ownership",
        owner: "web",
        cwd: "/tmp/every-code-worktree",
      });

      const client = mockAppServer.instances[0] as { config?: { cwd?: string } } | undefined;
      assert.ok(client);
      assert.equal(client.config?.cwd, "/tmp/every-code-worktree");
    }),
  );

  it.effect("omits unset effort when sending a default turn", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-effort");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        cwd: "/tmp/original-session",
        runtimeMode: "full-access",
      });
      yield* adapter.sendTurn({
        threadId,
        input: "hello",
      });

      const client = mockAppServer.instances[0];
      assert.ok(client);
      const sendTurnCall = client.requests.find(
        (request: { method: string; params: unknown }) => request.method === "sendUserTurn",
      );
      assert.ok(sendTurnCall);
      assert.equal(
        Object.prototype.hasOwnProperty.call(
          sendTurnCall.params as Record<string, unknown>,
          "effort",
        ),
        false,
      );
    }),
  );

  it.effect("includes the session cwd in workspace-write sandbox roots", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-workspace-write");
      const cwd = "/tmp/every-code-worktree";

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        cwd,
        runtimeMode: "auto-accept-edits",
      });
      yield* adapter.sendTurn({
        threadId,
        input: "hello",
      });

      const client = mockAppServer.instances[0];
      assert.ok(client);
      const sendTurnCall = client.requests.find(
        (request: { method: string; params: unknown }) => request.method === "sendUserTurn",
      );
      assert.ok(sendTurnCall);
      const sandboxPolicy = (sendTurnCall.params as Record<string, unknown>)
        .sandboxPolicy as Record<string, unknown>;
      assert.equal(sandboxPolicy.type, "workspace-write");
      assert.deepEqual(sandboxPolicy.writable_roots, [cwd]);
    }),
  );

  it.effect("sends supervised default turns with read-only sandbox settings", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-supervised-default-turn");
      const cwd = "/tmp/every-code-supervised-default-turn";

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        cwd,
        runtimeMode: "approval-required",
      });
      yield* adapter.sendTurn({
        threadId,
        input: "pwd",
      });

      const client = mockAppServer.instances[0];
      assert.ok(client);
      const sendTurnCall = client.requests.find(
        (request: { method: string; params: unknown }) => request.method === "sendUserTurn",
      );
      assert.ok(sendTurnCall);
      const params = sendTurnCall.params as Record<string, unknown>;
      const sandboxPolicy = params.sandboxPolicy as Record<string, unknown>;

      assert.equal(params.conversationId, "conv-1");
      assert.equal(params.cwd, cwd);
      assert.equal(params.approvalPolicy, "untrusted");
      assert.equal(sandboxPolicy.type, "read-only");
    }),
  );

  it.effect("passes approval and sandbox overrides when resuming a session", () =>
    Effect.gen(function* () {
      mockAppServer.handlers.push(async (_client, method, _params) => {
        switch (method) {
          case "initialize":
            return {};
          case "resumeConversation":
            return {
              conversationId: "conv-resumed",
              model: "gpt-5.4",
              rolloutPath: "/tmp/every-code-resumed.jsonl",
            };
          case "addConversationListener":
            return {
              subscriptionId: "sub-resumed",
            };
          default:
            throw new Error(`Unexpected mock request: ${method}`);
        }
      });
      const adapter = yield* EveryCodeAdapter;
      const cwd = "/tmp/every-code-supervised";

      yield* adapter.startSession({
        provider: "everyCode",
        threadId: asThreadId("thread-resume-supervised"),
        cwd,
        runtimeMode: "approval-required",
        resumeCursor: {
          conversationId: "conv-original",
          rolloutPath: "/tmp/every-code-original.jsonl",
        },
      });

      const client = mockAppServer.instances[0];
      assert.ok(client);
      const resumeCall = client.requests.find(
        (request: { method: string; params: unknown }) => request.method === "resumeConversation",
      );
      assert.ok(resumeCall);
      const params = resumeCall.params as Record<string, unknown>;
      const overrides = params.overrides as Record<string, unknown>;

      assert.equal(params.conversationId, "conv-original");
      assert.equal(params.path, "/tmp/every-code-original.jsonl");
      assert.equal(overrides.cwd, cwd);
      assert.equal(overrides.approvalPolicy, "untrusted");
      assert.equal(overrides.sandbox, "read-only");
    }),
  );

  it.effect("uses turn/start with collaboration mode for supported plan turns", () =>
    Effect.gen(function* () {
      mockAppServer.handlers.push(async (_client, method, params) => {
        switch (method) {
          case "initialize":
            return {};
          case "turn/start": {
            const record = params as Record<string, unknown>;
            if (!record.threadId) {
              throw new Error("Invalid turn/start params: missing field `threadId`");
            }
            return {
              turn: {
                id: "turn-plan-1",
              },
            };
          }
          case "newConversation":
            return {
              conversationId: "conv-plan",
              model: "gpt-5.4",
              rolloutPath: "/tmp/every-code-plan.jsonl",
            };
          case "addConversationListener":
            return {
              subscriptionId: "sub-plan",
            };
          default:
            throw new Error(`Unexpected mock request: ${method}`);
        }
      });
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-plan-mode");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        cwd: "/tmp/every-code-plan-cwd",
        runtimeMode: "approval-required",
        modelSelection: {
          provider: "everyCode",
          model: "gpt-5.4",
          options: {
            reasoningEffort: "high",
          },
        },
      });
      const turn = yield* adapter.sendTurn({
        threadId,
        input: "make a plan",
        interactionMode: "plan",
        modelSelection: {
          provider: "everyCode",
          model: "gpt-5.4",
          options: {
            reasoningEffort: "high",
          },
        },
      });

      assert.equal(turn.turnId, "turn-plan-1");
      const client = mockAppServer.instances[0];
      assert.ok(client);
      assert.equal(
        client.requests.some(
          (request: { method: string; params: unknown }) => request.method === "sendUserTurn",
        ),
        false,
      );
      const turnStartCalls = client.requests.filter(
        (request: { method: string; params: unknown }) => request.method === "turn/start",
      );
      assert.equal(turnStartCalls.length, 2);
      const params = turnStartCalls[1]?.params as Record<string, unknown>;
      const collaborationMode = params.collaborationMode as Record<string, unknown>;
      const settings = collaborationMode.settings as Record<string, unknown>;
      const sandboxPolicy = params.sandboxPolicy as Record<string, unknown>;

      assert.equal(params.threadId, "conv-plan");
      assert.equal(params.approvalPolicy, "untrusted");
      assert.equal(sandboxPolicy.type, "readOnly");
      assert.equal(collaborationMode.mode, "plan");
      assert.equal(settings.model, "gpt-5.4");
      assert.equal(settings.reasoning_effort, "high");
    }),
  );

  it.effect("closes the app-server client when startup fails", () =>
    Effect.gen(function* () {
      mockAppServer.handlers.push(async (_client, method, _params) => {
        switch (method) {
          case "initialize":
            return {};
          case "newConversation":
            throw new Error("boom");
          default:
            throw new Error(`Unexpected mock request: ${method}`);
        }
      });

      const adapter = yield* EveryCodeAdapter;
      const result = yield* adapter
        .startSession({
          provider: "everyCode",
          threadId: asThreadId("thread-startup-failure"),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      const client = mockAppServer.instances[0];
      assert.ok(client);
      assert.equal(client.closed, true);
      assert.equal(client.closeCalls.length, 1);
    }),
  );

  it.effect("resolves pending approval and user-input requests when a turn is interrupted", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-interrupt");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "need approval",
      });

      const client = mockAppServer.instances[0];
      assert.ok(client);
      client.emit("request", {
        id: "approval-1",
        method: "item/commandExecution/requestApproval",
        params: {
          callId: "call-1",
          command: ["echo", "hello"],
        },
      });
      client.emit("request", {
        id: "user-input-1",
        method: "item/tool/requestUserInput",
        params: {
          callId: "input-1",
          questions: [
            {
              id: "q1",
              header: "Header",
              question: "Proceed?",
              options: [
                {
                  label: "Yes",
                  description: "Continue",
                },
              ],
            },
          ],
        },
      });

      yield* sleep(20);
      yield* adapter.interruptTurn(threadId, turn.turnId);

      const staleApproval = yield* adapter
        .respondToRequest(threadId, ApprovalRequestId.make("uuid-6"), "accept")
        .pipe(Effect.result);
      assert.equal(staleApproval._tag, "Failure");

      const staleUserInput = yield* adapter
        .respondToUserInput(threadId, ApprovalRequestId.make("uuid-8"), {
          q1: "Yes",
        })
        .pipe(Effect.result);
      assert.equal(staleUserInput._tag, "Failure");
    }),
  );

  it.effect("opens and resolves modern file-change approval requests", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-file-change-approval");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "approval-required",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "write a file",
      });

      const client = mockAppServer.instances[0];
      assert.ok(client);

      const expectedRequestId = ApprovalRequestId.make(`uuid-${mockAppServer.nextUuid}`);
      const openedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      client.emit("request", {
        id: "file-change-approval-1",
        method: "item/fileChange/requestApproval",
        params: {
          turnId: turn.turnId,
          callId: "patch-call-1",
          reason: "Write everycode-supervised-check.txt",
        },
      });

      const opened = yield* Fiber.join(openedFiber);
      assert.equal(opened._tag, "Some");
      if (opened._tag !== "Some") {
        return;
      }
      assert.equal(opened.value.type, "request.opened");
      if (opened.value.type !== "request.opened") {
        return;
      }
      assert.equal(opened.value.turnId, turn.turnId);
      assert.equal(opened.value.itemId, "patch-call-1");
      assert.equal(opened.value.requestId, expectedRequestId);
      assert.equal(opened.value.payload.requestType, "file_change_approval");
      assert.equal(opened.value.payload.detail, "Write everycode-supervised-check.txt");

      const resolvedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* adapter.respondToRequest(threadId, expectedRequestId, "accept");

      const resolved = yield* Fiber.join(resolvedFiber);
      assert.equal(resolved._tag, "Some");
      if (resolved._tag !== "Some") {
        return;
      }
      assert.equal(resolved.value.type, "request.resolved");
      if (resolved.value.type !== "request.resolved") {
        return;
      }
      assert.equal(resolved.value.turnId, turn.turnId);
      assert.equal(resolved.value.itemId, "patch-call-1");
      assert.equal(resolved.value.requestId, expectedRequestId);
      assert.equal(resolved.value.payload.requestType, "file_change_approval");
      assert.equal(resolved.value.payload.decision, "accept");

      assert.deepEqual(client.responses, [
        {
          id: "file-change-approval-1",
          response: {
            result: {
              decision: "accept",
            },
          },
        },
      ]);
    }),
  );

  it.effect("opens and resolves modern command approval requests without legacy remapping", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-command-approval");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "approval-required",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "run git status",
      });

      const client = mockAppServer.instances[0];
      assert.ok(client);

      const expectedRequestId = ApprovalRequestId.make(`uuid-${mockAppServer.nextUuid}`);
      const openedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      client.emit("request", {
        id: "command-approval-1",
        method: "item/commandExecution/requestApproval",
        params: {
          turnId: turn.turnId,
          callId: "command-call-1",
          command: ["git", "status", "--short"],
          reason: "Inspect the worktree",
        },
      });

      const opened = yield* Fiber.join(openedFiber);
      assert.equal(opened._tag, "Some");
      if (opened._tag !== "Some") {
        return;
      }
      assert.equal(opened.value.type, "request.opened");
      if (opened.value.type !== "request.opened") {
        return;
      }
      assert.equal(opened.value.turnId, turn.turnId);
      assert.equal(opened.value.itemId, "command-call-1");
      assert.equal(opened.value.requestId, expectedRequestId);
      assert.equal(opened.value.payload.requestType, "command_execution_approval");
      assert.equal(opened.value.payload.detail, "git status --short");

      const resolvedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* adapter.respondToRequest(threadId, expectedRequestId, "acceptForSession");

      const resolved = yield* Fiber.join(resolvedFiber);
      assert.equal(resolved._tag, "Some");
      if (resolved._tag !== "Some") {
        return;
      }
      assert.equal(resolved.value.type, "request.resolved");
      if (resolved.value.type !== "request.resolved") {
        return;
      }
      assert.equal(resolved.value.turnId, turn.turnId);
      assert.equal(resolved.value.itemId, "command-call-1");
      assert.equal(resolved.value.requestId, expectedRequestId);
      assert.equal(resolved.value.payload.requestType, "command_execution_approval");
      assert.equal(resolved.value.payload.decision, "acceptForSession");

      assert.deepEqual(client.responses, [
        {
          id: "command-approval-1",
          response: {
            result: {
              decision: "acceptForSession",
            },
          },
        },
      ]);
    }),
  );

  it.effect("opens and resolves modern user-input requests", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-user-input-request");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "ask a follow-up question",
      });

      const client = mockAppServer.instances[0];
      assert.ok(client);

      const expectedRequestId = ApprovalRequestId.make(`uuid-${mockAppServer.nextUuid}`);
      const requestedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      client.emit("request", {
        id: "user-input-request-1",
        method: "item/tool/requestUserInput",
        params: {
          turnId: turn.turnId,
          callId: "input-call-1",
          questions: [
            {
              id: "review_scope",
              header: "Scope",
              question: "What should I review?",
              options: [
                {
                  label: "Diff",
                  description: "Review the changed files only.",
                },
                {
                  label: "Repo",
                  description: "Review the whole repository.",
                },
              ],
            },
          ],
        },
      });

      const requested = yield* Fiber.join(requestedFiber);
      assert.equal(requested._tag, "Some");
      if (requested._tag !== "Some") {
        return;
      }
      assert.equal(requested.value.type, "user-input.requested");
      if (requested.value.type !== "user-input.requested") {
        return;
      }
      assert.equal(requested.value.turnId, turn.turnId);
      assert.equal(requested.value.itemId, "input-call-1");
      assert.equal(requested.value.requestId, expectedRequestId);
      assert.deepEqual(requested.value.payload.questions, [
        {
          id: "review_scope",
          header: "Scope",
          question: "What should I review?",
          multiSelect: false,
          options: [
            {
              label: "Diff",
              description: "Review the changed files only.",
            },
            {
              label: "Repo",
              description: "Review the whole repository.",
            },
          ],
        },
      ]);

      const resolvedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* adapter.respondToUserInput(threadId, expectedRequestId, {
        review_scope: "Diff",
      });

      const resolved = yield* Fiber.join(resolvedFiber);
      assert.equal(resolved._tag, "Some");
      if (resolved._tag !== "Some") {
        return;
      }
      assert.equal(resolved.value.type, "user-input.resolved");
      if (resolved.value.type !== "user-input.resolved") {
        return;
      }
      assert.equal(resolved.value.turnId, turn.turnId);
      assert.equal(resolved.value.itemId, "input-call-1");
      assert.equal(resolved.value.requestId, expectedRequestId);
      assert.deepEqual(resolved.value.payload.answers, {
        review_scope: "Diff",
      });

      assert.deepEqual(client.responses, [
        {
          id: "user-input-request-1",
          response: {
            result: {
              answers: {
                review_scope: {
                  answers: ["Diff"],
                },
              },
            },
          },
        },
      ]);
    }),
  );

  it.effect("rejects malformed modern user-input requests", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-user-input-invalid-request");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const client = mockAppServer.instances[0];
      assert.ok(client);

      client.emit("request", {
        id: "user-input-invalid-1",
        method: "item/tool/requestUserInput",
        params: {
          callId: "input-invalid-1",
          questions: [
            {
              id: "review_scope",
              header: "Scope",
              question: "What should I review?",
              options: [
                {
                  label: "Diff",
                },
              ],
            },
          ],
        },
      });

      yield* sleep(20);

      assert.deepEqual(client.responses, [
        {
          id: "user-input-invalid-1",
          response: {
            error: {
              code: -32602,
              message: "Unsupported user-input request payload.",
            },
          },
        },
      ]);
    }),
  );

  it.effect("rejects unsupported modern app-server requests", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-unsupported-request");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const client = mockAppServer.instances[0];
      assert.ok(client);

      client.emit("request", {
        id: "unsupported-request-1",
        method: "item/tool/unsupported",
        params: {
          callId: "unsupported-call-1",
        },
      });

      yield* sleep(20);

      assert.deepEqual(client.responses, [
        {
          id: "unsupported-request-1",
          response: {
            error: {
              code: -32601,
              message: "Unsupported server request: item/tool/unsupported",
            },
          },
        },
      ]);
    }),
  );

  it.effect("remaps legacy command approval decisions to the old app-server shape", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-legacy-command-approval");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "approval-required",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "run ls",
      });

      const client = mockAppServer.instances[0];
      assert.ok(client);

      const expectedRequestId = ApprovalRequestId.make(`uuid-${mockAppServer.nextUuid}`);
      const openedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      client.emit("request", {
        id: "legacy-command-approval-1",
        method: "execCommandApproval",
        params: {
          turnId: turn.turnId,
          callId: "legacy-command-call-1",
          command: ["ls", "-1"],
        },
      });

      const opened = yield* Fiber.join(openedFiber);
      assert.equal(opened._tag, "Some");
      if (opened._tag !== "Some") {
        return;
      }
      assert.equal(opened.value.type, "request.opened");
      if (opened.value.type !== "request.opened") {
        return;
      }
      assert.equal(opened.value.turnId, turn.turnId);
      assert.equal(opened.value.itemId, "legacy-command-call-1");
      assert.equal(opened.value.requestId, expectedRequestId);
      assert.equal(opened.value.payload.requestType, "command_execution_approval");
      assert.equal(opened.value.payload.detail, "ls -1");

      const resolvedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* adapter.respondToRequest(threadId, expectedRequestId, "acceptForSession");

      const resolved = yield* Fiber.join(resolvedFiber);
      assert.equal(resolved._tag, "Some");
      if (resolved._tag !== "Some") {
        return;
      }
      assert.equal(resolved.value.type, "request.resolved");
      if (resolved.value.type !== "request.resolved") {
        return;
      }
      assert.equal(resolved.value.turnId, turn.turnId);
      assert.equal(resolved.value.itemId, "legacy-command-call-1");
      assert.equal(resolved.value.requestId, expectedRequestId);
      assert.equal(resolved.value.payload.requestType, "command_execution_approval");
      assert.equal(resolved.value.payload.decision, "acceptForSession");

      assert.deepEqual(client.responses, [
        {
          id: "legacy-command-approval-1",
          response: {
            result: {
              decision: "approved_for_session",
            },
          },
        },
      ]);
    }),
  );

  it.effect("remaps legacy file-change approval decisions to the old app-server shape", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-legacy-file-change-approval");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "approval-required",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "apply a patch",
      });

      const client = mockAppServer.instances[0];
      assert.ok(client);

      const expectedRequestId = ApprovalRequestId.make(`uuid-${mockAppServer.nextUuid}`);
      const openedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      client.emit("request", {
        id: "legacy-file-change-approval-1",
        method: "applyPatchApproval",
        params: {
          turnId: turn.turnId,
          callId: "legacy-patch-call-1",
          reason: "Modify tracked files",
        },
      });

      const opened = yield* Fiber.join(openedFiber);
      assert.equal(opened._tag, "Some");
      if (opened._tag !== "Some") {
        return;
      }
      assert.equal(opened.value.type, "request.opened");
      if (opened.value.type !== "request.opened") {
        return;
      }
      assert.equal(opened.value.turnId, turn.turnId);
      assert.equal(opened.value.itemId, "legacy-patch-call-1");
      assert.equal(opened.value.requestId, expectedRequestId);
      assert.equal(opened.value.payload.requestType, "file_change_approval");
      assert.equal(opened.value.payload.detail, "Modify tracked files");

      const resolvedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* adapter.respondToRequest(threadId, expectedRequestId, "decline");

      const resolved = yield* Fiber.join(resolvedFiber);
      assert.equal(resolved._tag, "Some");
      if (resolved._tag !== "Some") {
        return;
      }
      assert.equal(resolved.value.type, "request.resolved");
      if (resolved.value.type !== "request.resolved") {
        return;
      }
      assert.equal(resolved.value.turnId, turn.turnId);
      assert.equal(resolved.value.itemId, "legacy-patch-call-1");
      assert.equal(resolved.value.requestId, expectedRequestId);
      assert.equal(resolved.value.payload.requestType, "file_change_approval");
      assert.equal(resolved.value.payload.decision, "decline");

      assert.deepEqual(client.responses, [
        {
          id: "legacy-file-change-approval-1",
          response: {
            result: {
              decision: "denied",
            },
          },
        },
      ]);
    }),
  );

  it.effect("remaps legacy cancellation decisions to abort for the old app-server shape", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-legacy-cancel-approval");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "approval-required",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "attempt a patch",
      });

      const client = mockAppServer.instances[0];
      assert.ok(client);

      const expectedRequestId = ApprovalRequestId.make(`uuid-${mockAppServer.nextUuid}`);
      const openedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      client.emit("request", {
        id: "legacy-cancel-approval-1",
        method: "applyPatchApproval",
        params: {
          turnId: turn.turnId,
          callId: "legacy-cancel-call-1",
          reason: "Abort the patch request",
        },
      });

      const opened = yield* Fiber.join(openedFiber);
      assert.equal(opened._tag, "Some");
      if (opened._tag !== "Some") {
        return;
      }
      assert.equal(opened.value.type, "request.opened");
      if (opened.value.type !== "request.opened") {
        return;
      }
      assert.equal(opened.value.turnId, turn.turnId);
      assert.equal(opened.value.itemId, "legacy-cancel-call-1");
      assert.equal(opened.value.requestId, expectedRequestId);
      assert.equal(opened.value.payload.requestType, "file_change_approval");
      assert.equal(opened.value.payload.detail, "Abort the patch request");

      const resolvedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* adapter.respondToRequest(threadId, expectedRequestId, "cancel");

      const resolved = yield* Fiber.join(resolvedFiber);
      assert.equal(resolved._tag, "Some");
      if (resolved._tag !== "Some") {
        return;
      }
      assert.equal(resolved.value.type, "request.resolved");
      if (resolved.value.type !== "request.resolved") {
        return;
      }
      assert.equal(resolved.value.turnId, turn.turnId);
      assert.equal(resolved.value.itemId, "legacy-cancel-call-1");
      assert.equal(resolved.value.requestId, expectedRequestId);
      assert.equal(resolved.value.payload.requestType, "file_change_approval");
      assert.equal(resolved.value.payload.decision, "cancel");

      assert.deepEqual(client.responses, [
        {
          id: "legacy-cancel-approval-1",
          response: {
            result: {
              decision: "abort",
            },
          },
        },
      ]);
    }),
  );

  it.effect("records and rejects unsupported dynamic tool-call requests", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-dynamic-tool-call");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 2).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);
      client.emit("request", {
        id: "dynamic-tool-1",
        method: "dynamicToolCall",
        params: {
          turnId: "turn-dynamic-1",
          callId: "dynamic-call-1",
          tool: "custom_lookup",
          arguments: {
            query: "repo status",
          },
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "request.opened");
      if (events[0]?.type === "request.opened") {
        assert.equal(events[0].turnId, "turn-dynamic-1");
        assert.equal(events[0].itemId, "dynamic-call-1");
        assert.equal(events[0].payload.requestType, "dynamic_tool_call");
        assert.equal(events[0].payload.detail, "custom_lookup");
      }

      assert.equal(events[1]?.type, "request.resolved");
      if (events[1]?.type === "request.resolved") {
        assert.equal(events[1].turnId, "turn-dynamic-1");
        assert.equal(events[1].itemId, "dynamic-call-1");
        assert.equal(events[1].payload.requestType, "dynamic_tool_call");
        assert.equal(events[1].payload.decision, "unsupported");
      }

      assert.deepEqual(client.responses, [
        {
          id: "dynamic-tool-1",
          response: {
            result: {
              output: "Dynamic tool calls are not supported by T3 Code yet.",
              contentItems: [
                {
                  type: "inputText",
                  text: "Dynamic tool calls are not supported by T3 Code yet.",
                },
              ],
              success: false,
            },
          },
        },
      ]);
    }),
  );

  it.effect("maps direct modern delta notification aliases into canonical content streams", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-direct-delta-aliases");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "exercise direct delta aliases",
      });

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 4).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);
      client.emit("notification", {
        method: "item/agentMessage/delta",
        params: {
          itemId: "assistant-direct-alias-1",
          delta: "Assistant delta.",
          contentIndex: 1,
        },
      });
      client.emit("notification", {
        method: "item/reasoning/textDelta",
        params: {
          turnId: turn.turnId,
          itemId: "reasoning-direct-alias-1",
          delta: "Reasoning delta.",
          contentIndex: 0,
        },
      });
      client.emit("notification", {
        method: "item/commandExecution/outputDelta",
        params: {
          turnId: turn.turnId,
          itemId: "command-direct-alias-1",
          delta: "Command output.",
        },
      });
      client.emit("notification", {
        method: "item/fileChange/outputDelta",
        params: {
          turnId: turn.turnId,
          itemId: "file-change-direct-alias-1",
          delta: "File change output.",
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "content.delta");
      if (events[0]?.type === "content.delta") {
        assert.equal(events[0].turnId, turn.turnId);
        assert.equal(events[0].itemId, "assistant-direct-alias-1");
        assert.equal(events[0].payload.streamKind, "assistant_text");
        assert.equal(events[0].payload.contentIndex, 1);
        assert.equal(events[0].payload.delta, "Assistant delta.");
      }

      assert.equal(events[1]?.type, "content.delta");
      if (events[1]?.type === "content.delta") {
        assert.equal(events[1].turnId, turn.turnId);
        assert.equal(events[1].itemId, "reasoning-direct-alias-1");
        assert.equal(events[1].payload.streamKind, "reasoning_text");
        assert.equal(events[1].payload.contentIndex, 0);
        assert.equal(events[1].payload.delta, "Reasoning delta.");
      }

      assert.equal(events[2]?.type, "content.delta");
      if (events[2]?.type === "content.delta") {
        assert.equal(events[2].turnId, turn.turnId);
        assert.equal(events[2].itemId, "command-direct-alias-1");
        assert.equal(events[2].payload.streamKind, "command_output");
        assert.equal(events[2].payload.delta, "Command output.");
      }

      assert.equal(events[3]?.type, "content.delta");
      if (events[3]?.type === "content.delta") {
        assert.equal(events[3].turnId, turn.turnId);
        assert.equal(events[3].itemId, "file-change-direct-alias-1");
        assert.equal(events[3].payload.streamKind, "file_change_output");
        assert.equal(events[3].payload.delta, "File change output.");
      }
    }),
  );

  it.effect("maps remaining legacy unsupported callback notifications into runtime warnings", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-legacy-unsupported-callbacks");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "exercise unsupported legacy callbacks",
      });

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 4).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);
      client.emit("notification", {
        method: "codex/event/apply_patch_approval_request",
        params: {
          id: "evt-legacy-patch-approval",
          msg: {
            type: "apply_patch_approval_request",
            turn_id: turn.turnId,
            call_id: "legacy-patch-approval-call-1",
            reason: "Patch tracked files",
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/request_user_input",
        params: {
          id: "evt-legacy-user-input",
          msg: {
            type: "request_user_input",
            turn_id: turn.turnId,
            call_id: "legacy-user-input-call-1",
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/dynamic_tool_call_request",
        params: {
          id: "evt-legacy-dynamic-tool",
          msg: {
            type: "dynamic_tool_call_request",
            turn_id: turn.turnId,
            call_id: "legacy-dynamic-tool-call-1",
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/elicitation_request",
        params: {
          id: "evt-legacy-elicitation",
          msg: {
            type: "elicitation_request",
            turn_id: turn.turnId,
            call_id: "legacy-elicitation-call-1",
          },
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "runtime.warning");
      if (events[0]?.type === "runtime.warning") {
        assert.equal(events[0].turnId, turn.turnId);
        assert.equal(events[0].itemId, "legacy-patch-approval-call-1");
        assert.equal(
          events[0].payload.message,
          "Legacy patch approval notifications cannot be answered by T3 Code.",
        );
      }

      assert.equal(events[1]?.type, "runtime.warning");
      if (events[1]?.type === "runtime.warning") {
        assert.equal(events[1].turnId, turn.turnId);
        assert.equal(events[1].itemId, "legacy-user-input-call-1");
        assert.equal(
          events[1].payload.message,
          "Legacy user-input notifications cannot be answered by T3 Code.",
        );
      }

      assert.equal(events[2]?.type, "runtime.warning");
      if (events[2]?.type === "runtime.warning") {
        assert.equal(events[2].turnId, turn.turnId);
        assert.equal(events[2].itemId, "legacy-dynamic-tool-call-1");
        assert.equal(
          events[2].payload.message,
          "Legacy dynamic tool-call notifications cannot be answered by T3 Code.",
        );
      }

      assert.equal(events[3]?.type, "runtime.warning");
      if (events[3]?.type === "runtime.warning") {
        assert.equal(events[3].turnId, turn.turnId);
        assert.equal(events[3].itemId, "legacy-elicitation-call-1");
        assert.equal(
          events[3].payload.message,
          "Legacy MCP elicitation notifications cannot be answered by T3 Code.",
        );
      }
    }),
  );

  it.effect(
    "maps Every Code hook and MCP notifications into canonical runtime activity events",
    () =>
      Effect.gen(function* () {
        enqueueHappyPathSession();
        const adapter = yield* EveryCodeAdapter;
        const threadId = asThreadId("thread-native-activity");

        yield* adapter.startSession({
          provider: "everyCode",
          threadId,
          runtimeMode: "full-access",
        });
        yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

        const eventsFiber = yield* Stream.take(adapter.streamEvents, 5).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const client = mockAppServer.instances[0];
        assert.ok(client);

        client.emit("notification", {
          method: "codex/event/exec_command_begin",
          params: {
            id: "evt-hook-begin",
            msg: {
              type: "exec_command_begin",
              turn_id: "turn-native-1",
              call_id: "shell_hook_tool_before_1",
              command: ["echo", "before"],
              cwd: "/tmp",
              source: "agent",
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/exec_command_output_delta",
          params: {
            id: "evt-hook-progress",
            msg: {
              type: "exec_command_output_delta",
              turn_id: "turn-native-1",
              call_id: "shell_hook_tool_before_1",
              stream: "stdout",
              chunk: "running hook\n",
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/exec_command_end",
          params: {
            id: "evt-hook-end",
            msg: {
              type: "exec_command_end",
              turn_id: "turn-native-1",
              call_id: "shell_hook_tool_before_1",
              command: ["echo", "before"],
              cwd: "/tmp",
              source: "agent",
              stdout: "running hook\n",
              stderr: "",
              aggregated_output: "running hook\n",
              exit_code: 0,
              duration: "0.1s",
              formatted_output: "running hook",
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/mcp_tool_call_begin",
          params: {
            id: "evt-mcp-begin",
            msg: {
              type: "mcp_tool_call_begin",
              call_id: "mcp-1",
              invocation: {
                server: "filesystem",
                tool: "read_file",
                arguments: {
                  path: "README.md",
                },
              },
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/mcp_tool_call_end",
          params: {
            id: "evt-mcp-end",
            msg: {
              type: "mcp_tool_call_end",
              call_id: "mcp-1",
              invocation: {
                server: "filesystem",
                tool: "read_file",
                arguments: {
                  path: "README.md",
                },
              },
              duration: "1.2s",
              result: {
                Ok: {
                  content: [],
                },
              },
            },
          },
        });

        const events = Array.from(yield* Fiber.join(eventsFiber));
        assert.equal(events[0]?.type, "hook.started");
        if (events[0]?.type === "hook.started") {
          assert.equal(events[0].turnId, "turn-native-1");
          assert.equal(events[0].payload.hookId, "shell_hook_tool_before_1");
          assert.equal(events[0].payload.hookName, "ToolBefore");
          assert.equal(events[0].payload.hookEvent, "tool.before");
        }

        assert.equal(events[1]?.type, "hook.progress");
        if (events[1]?.type === "hook.progress") {
          assert.equal(events[1].payload.hookId, "shell_hook_tool_before_1");
          assert.equal(events[1].payload.stdout, "running hook\n");
        }

        assert.equal(events[2]?.type, "hook.completed");
        if (events[2]?.type === "hook.completed") {
          assert.equal(events[2].payload.hookId, "shell_hook_tool_before_1");
          assert.equal(events[2].payload.outcome, "success");
          assert.equal(events[2].payload.exitCode, 0);
        }

        assert.equal(events[3]?.type, "tool.progress");
        if (events[3]?.type === "tool.progress") {
          assert.equal(events[3].payload.toolUseId, "mcp-1");
          assert.equal(events[3].payload.toolName, "mcp");
          assert.equal(events[3].payload.summary, "filesystem/read_file");
        }

        assert.equal(events[4]?.type, "tool.summary");
        if (events[4]?.type === "tool.summary") {
          assert.deepEqual(events[4].payload.precedingToolUseIds, ["mcp-1"]);
          assert.match(events[4].payload.summary, /filesystem\/read_file completed/);
        }
      }),
  );

  it.effect("maps Every Code patch notifications into file persistence runtime events", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-patch-activity");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 3).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);

      client.emit("notification", {
        method: "codex/event/patch_apply_begin",
        params: {
          id: "evt-patch-begin",
          msg: {
            type: "patch_apply_begin",
            turn_id: "turn-patch-1",
            call_id: "patch-1",
            auto_approved: true,
            changes: {
              "src/provider.ts": {
                type: "update",
                unified_diff: "@@ -1 +1 @@",
                move_path: null,
              },
              "src/runtime.ts": {
                type: "add",
                content: "export const runtime = true;\n",
              },
            },
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/patch_apply_end",
        params: {
          id: "evt-patch-end",
          msg: {
            type: "patch_apply_end",
            turn_id: "turn-patch-1",
            call_id: "patch-1",
            stdout: "Applied patch successfully",
            stderr: "",
            success: true,
            changes: {
              "src/provider.ts": {
                type: "update",
                unified_diff: "@@ -1 +1 @@",
                move_path: null,
              },
              "src/runtime.ts": {
                type: "add",
                content: "export const runtime = true;\n",
              },
            },
          },
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "tool.progress");
      if (events[0]?.type === "tool.progress") {
        assert.equal(events[0].payload.toolUseId, "patch-1");
        assert.equal(events[0].payload.toolName, "apply_patch");
        assert.equal(events[0].payload.summary, "Applying patch to 2 files");
      }

      assert.equal(events[1]?.type, "tool.summary");
      if (events[1]?.type === "tool.summary") {
        assert.deepEqual(events[1].payload.precedingToolUseIds, ["patch-1"]);
        assert.equal(events[1].payload.summary, "Patch applied to 2 files");
      }

      assert.equal(events[2]?.type, "files.persisted");
      if (events[2]?.type === "files.persisted") {
        assert.deepEqual(events[2].payload.files, [
          {
            filename: "src/provider.ts",
            fileId: "src/provider.ts",
          },
          {
            filename: "src/runtime.ts",
            fileId: "src/runtime.ts",
          },
        ]);
      }
    }),
  );

  it.effect("maps Every Code plan, diff, and abort notifications into canonical turn events", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-turn-events");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "show plan",
      });

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 3).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);

      client.emit("notification", {
        method: "codex/event/plan_update",
        params: {
          id: "evt-plan-update",
          msg: {
            type: "plan_update",
            explanation: "Track the rollout in three steps",
            plan: [
              {
                step: "Inspect adapter coverage",
                status: "completed",
              },
              {
                step: "Emit native activities",
                status: "in_progress",
              },
            ],
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/turn_diff",
        params: {
          id: "evt-turn-diff",
          msg: {
            type: "turn_diff",
            unified_diff: "@@ -1 +1 @@\n-old\n+new\n",
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/turn_aborted",
        params: {
          id: "evt-turn-aborted",
          msg: {
            type: "turn_aborted",
            reason: "replaced",
          },
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "turn.plan.updated");
      if (events[0]?.type === "turn.plan.updated") {
        assert.equal(events[0].turnId, turn.turnId);
        assert.equal(events[0].payload.explanation, "Track the rollout in three steps");
        assert.deepEqual(events[0].payload.plan, [
          {
            step: "Inspect adapter coverage",
            status: "completed",
          },
          {
            step: "Emit native activities",
            status: "inProgress",
          },
        ]);
      }

      assert.equal(events[1]?.type, "turn.diff.updated");
      if (events[1]?.type === "turn.diff.updated") {
        assert.equal(events[1].turnId, turn.turnId);
        assert.equal(events[1].payload.unifiedDiff, "@@ -1 +1 @@\n-old\n+new\n");
      }

      assert.equal(events[2]?.type, "turn.aborted");
      if (events[2]?.type === "turn.aborted") {
        assert.equal(events[2].turnId, turn.turnId);
        assert.equal(events[2].payload.reason, "replaced");
      }
    }),
  );

  it.effect(
    "maps Every Code task lifecycle notifications into canonical task and turn events",
    () =>
      Effect.gen(function* () {
        enqueueHappyPathSession();
        const adapter = yield* EveryCodeAdapter;
        const threadId = asThreadId("thread-task-events");

        yield* adapter.startSession({
          provider: "everyCode",
          threadId,
          runtimeMode: "full-access",
        });
        yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

        const turn = yield* adapter.sendTurn({
          threadId,
          input: "start the task",
        });

        const eventsFiber = yield* Stream.take(adapter.streamEvents, 4).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const client = mockAppServer.instances[0];
        assert.ok(client);

        client.emit("notification", {
          method: "codex/event/task_started",
          params: {
            id: "submission-legacy-1",
            msg: {
              type: "task_started",
              turn_id: "provider-turn-1",
              collaboration_mode_kind: "default",
              model_context_window: null,
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/task_complete",
          params: {
            id: "submission-legacy-1",
            msg: {
              type: "task_complete",
              turn_id: "provider-turn-1",
              last_agent_message: "Finished the requested task.",
            },
          },
        });

        const events = Array.from(yield* Fiber.join(eventsFiber));
        assert.equal(events[0]?.type, "task.started");
        if (events[0]?.type === "task.started") {
          assert.equal(events[0].turnId, "provider-turn-1");
          assert.equal(events[0].payload.taskId, "provider-turn-1");
          assert.equal(events[0].payload.taskType, "default");
        }

        assert.equal(events[1]?.type, "turn.started");
        if (events[1]?.type === "turn.started") {
          assert.equal(events[1].turnId, "provider-turn-1");
        }

        assert.equal(events[2]?.type, "task.completed");
        if (events[2]?.type === "task.completed") {
          assert.equal(events[2].turnId, "provider-turn-1");
          assert.equal(events[2].payload.taskId, "provider-turn-1");
          assert.equal(events[2].payload.status, "completed");
          assert.equal(events[2].payload.summary, "Finished the requested task.");
        }

        assert.equal(events[3]?.type, "turn.completed");
        if (events[3]?.type === "turn.completed") {
          assert.equal(events[3].turnId, "provider-turn-1");
          assert.equal(events[3].payload.state, "completed");
        }

        const sessions = yield* adapter.listSessions();
        const currentSession = sessions.find((session) => session.threadId === threadId);
        assert.ok(currentSession);
        assert.equal(currentSession.activeTurnId, undefined);
        assert.notEqual(turn.turnId, "submission-legacy-1");
      }),
  );

  it.effect("promotes the canonical turn id when legacy task_started lacks turn_id", () =>
    Effect.gen(function* () {
      mockAppServer.handlers.push(async (_client, method, _params) => {
        switch (method) {
          case "initialize":
            return {};
          case "turn/start":
            return {
              turn: {
                id: "turn-plan-temp-1",
              },
            };
          case "newConversation":
            return {
              conversationId: "conv-plan-promote",
              model: "gpt-5.4",
              rolloutPath: "/tmp/every-code-plan-promote.jsonl",
            };
          case "addConversationListener":
            return {
              subscriptionId: "sub-plan-promote",
            };
          default:
            throw new Error(`Unexpected mock request: ${method}`);
        }
      });
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-plan-promote");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
        modelSelection: {
          provider: "everyCode",
          model: "gpt-5.4",
        },
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "plan this change",
        interactionMode: "plan",
        modelSelection: {
          provider: "everyCode",
          model: "gpt-5.4",
        },
      });

      assert.equal(turn.turnId, "turn-plan-temp-1");

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 5).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);

      client.emit("notification", {
        method: "codex/event/task_started",
        params: {
          id: "submission-legacy-promote-1",
          msg: {
            type: "task_started",
            collaboration_mode_kind: "plan",
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/agent_message_delta",
        params: {
          id: "msg-plan-promote-1",
          msg: {
            type: "agent_message_delta",
            turn_id: "provider-turn-plan-1",
            delta: "1. Add a route",
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/task_complete",
        params: {
          id: "submission-legacy-promote-1",
          msg: {
            type: "task_complete",
            turn_id: "provider-turn-plan-1",
            last_agent_message: "Plan ready.",
          },
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "task.started");
      if (events[0]?.type === "task.started") {
        assert.equal(events[0].turnId, "turn-plan-temp-1");
        assert.equal(events[0].payload.taskId, "turn-plan-temp-1");
        assert.equal(events[0].payload.taskType, "plan");
      }

      assert.equal(events[1]?.type, "turn.started");
      if (events[1]?.type === "turn.started") {
        assert.equal(events[1].turnId, "provider-turn-plan-1");
      }

      assert.equal(events[2]?.type, "content.delta");
      if (events[2]?.type === "content.delta") {
        assert.equal(events[2].turnId, "provider-turn-plan-1");
        assert.equal(events[2].payload.delta, "1. Add a route");
      }

      assert.equal(events[3]?.type, "task.completed");
      if (events[3]?.type === "task.completed") {
        assert.equal(events[3].turnId, "provider-turn-plan-1");
        assert.equal(events[3].payload.taskId, "provider-turn-plan-1");
        assert.equal(events[3].payload.summary, "Plan ready.");
      }

      assert.equal(events[4]?.type, "turn.completed");
      if (events[4]?.type === "turn.completed") {
        assert.equal(events[4].turnId, "provider-turn-plan-1");
        assert.equal(events[4].payload.state, "completed");
      }

      const sessions = yield* adapter.listSessions();
      const currentSession = sessions.find((session) => session.threadId === threadId);
      assert.ok(currentSession);
      assert.equal(currentSession.activeTurnId, undefined);
    }),
  );

  it.effect(
    "maps Every Code session metadata and reasoning notifications into canonical runtime events",
    () =>
      Effect.gen(function* () {
        enqueueHappyPathSession();
        const adapter = yield* EveryCodeAdapter;
        const threadId = asThreadId("thread-metadata-events");

        yield* adapter.startSession({
          provider: "everyCode",
          threadId,
          runtimeMode: "full-access",
        });
        yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

        const turn = yield* adapter.sendTurn({
          threadId,
          input: "reason about the next step",
        });

        const eventsFiber = yield* Stream.take(adapter.streamEvents, 4).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const client = mockAppServer.instances[0];
        assert.ok(client);

        client.emit("notification", {
          method: "codex/event/session_configured",
          params: {
            id: "evt-session-configured",
            msg: {
              type: "session_configured",
              model: "gpt-5.4-mini",
              cwd: "/tmp/every-code-session",
              rollout_path: "/tmp/updated-rollout.jsonl",
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/thread_name_updated",
          params: {
            id: "evt-thread-name",
            msg: {
              type: "thread_name_updated",
              thread_name: "Every Code rollout",
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/agent_reasoning",
          params: {
            id: turn.turnId,
            msg: {
              type: "agent_reasoning",
              turn_id: turn.turnId,
              text: "Compare the native event stream before updating the adapter.",
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/reasoning_content_delta",
          params: {
            id: turn.turnId,
            msg: {
              type: "reasoning_content_delta",
              turn_id: turn.turnId,
              item_id: "reasoning-1",
              delta: "Inspect the hook payloads first.",
              summary_index: 0,
            },
          },
        });

        const events = Array.from(yield* Fiber.join(eventsFiber));
        assert.equal(events[0]?.type, "session.configured");
        if (events[0]?.type === "session.configured") {
          assert.equal((events[0].payload.config as Record<string, unknown>).model, "gpt-5.4-mini");
        }

        assert.equal(events[1]?.type, "thread.metadata.updated");
        if (events[1]?.type === "thread.metadata.updated") {
          assert.equal(events[1].payload.name, "Every Code rollout");
        }

        assert.equal(events[2]?.type, "task.progress");
        if (events[2]?.type === "task.progress") {
          assert.equal(events[2].turnId, turn.turnId);
          assert.equal(events[2].payload.taskId, turn.turnId);
          assert.equal(
            events[2].payload.description,
            "Compare the native event stream before updating the adapter.",
          );
        }

        assert.equal(events[3]?.type, "content.delta");
        if (events[3]?.type === "content.delta") {
          assert.equal(events[3].turnId, turn.turnId);
          assert.equal(events[3].itemId, "reasoning-1");
          assert.equal(events[3].payload.streamKind, "reasoning_summary_text");
          assert.equal(events[3].payload.summaryIndex, 0);
          assert.equal(events[3].payload.delta, "Inspect the hook payloads first.");
        }
      }),
  );

  it.effect(
    "maps Every Code legacy item lifecycle and delta notifications into canonical runtime events",
    () =>
      Effect.gen(function* () {
        enqueueHappyPathSession();
        const adapter = yield* EveryCodeAdapter;
        const threadId = asThreadId("thread-legacy-items");

        yield* adapter.startSession({
          provider: "everyCode",
          threadId,
          runtimeMode: "full-access",
        });
        yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

        const turn = yield* adapter.sendTurn({
          threadId,
          input: "stream the legacy item events",
        });

        const eventsFiber = yield* Stream.take(adapter.streamEvents, 6).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const client = mockAppServer.instances[0];
        assert.ok(client);

        client.emit("notification", {
          method: "codex/event/item_started",
          params: {
            id: "evt-item-started",
            msg: {
              type: "item_started",
              turn_id: turn.turnId,
              item: {
                type: "Reasoning",
                id: "reasoning-legacy-1",
                summary_text: ["Compare the legacy and canonical item streams."],
                raw_content: [],
              },
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/reasoning_raw_content_delta",
          params: {
            id: "evt-reasoning-raw-delta",
            msg: {
              type: "reasoning_raw_content_delta",
              turn_id: turn.turnId,
              item_id: "reasoning-legacy-1",
              delta: "Inspect the plan stream next.",
              content_index: 0,
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/terminal_interaction",
          params: {
            id: "evt-terminal-input",
            msg: {
              type: "terminal_interaction",
              call_id: "cmd-legacy-1",
              process_id: "4242",
              stdin: "y\n",
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/item_started",
          params: {
            id: "evt-plan-item-started",
            msg: {
              type: "item_started",
              turn_id: turn.turnId,
              item: {
                type: "Plan",
                id: "plan-legacy-1",
                text: "1. Compare\n2. Patch",
              },
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/plan_delta",
          params: {
            id: "evt-plan-delta",
            msg: {
              type: "plan_delta",
              turn_id: turn.turnId,
              item_id: "plan-legacy-1",
              delta: "\n3. Validate",
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/item_completed",
          params: {
            id: "evt-plan-item-completed",
            msg: {
              type: "item_completed",
              turn_id: turn.turnId,
              item: {
                type: "Plan",
                id: "plan-legacy-1",
                text: "1. Compare\n2. Patch\n3. Validate",
              },
            },
          },
        });

        const events = Array.from(yield* Fiber.join(eventsFiber));
        assert.equal(events[0]?.type, "item.started");
        if (events[0]?.type === "item.started") {
          assert.equal(events[0].turnId, turn.turnId);
          assert.equal(events[0].itemId, "reasoning-legacy-1");
          assert.equal(events[0].payload.itemType, "reasoning");
          assert.equal(events[0].payload.status, "inProgress");
          assert.equal(events[0].payload.detail, "Compare the legacy and canonical item streams.");
        }

        assert.equal(events[1]?.type, "content.delta");
        if (events[1]?.type === "content.delta") {
          assert.equal(events[1].turnId, turn.turnId);
          assert.equal(events[1].itemId, "reasoning-legacy-1");
          assert.equal(events[1].payload.streamKind, "reasoning_text");
          assert.equal(events[1].payload.contentIndex, 0);
          assert.equal(events[1].payload.delta, "Inspect the plan stream next.");
        }

        assert.equal(events[2]?.type, "item.updated");
        if (events[2]?.type === "item.updated") {
          assert.equal(events[2].turnId, turn.turnId);
          assert.equal(events[2].itemId, "cmd-legacy-1");
          assert.equal(events[2].payload.itemType, "command_execution");
          assert.equal(events[2].payload.detail, "y");
        }

        assert.equal(events[3]?.type, "item.started");
        if (events[3]?.type === "item.started") {
          assert.equal(events[3].itemId, "plan-legacy-1");
          assert.equal(events[3].payload.itemType, "plan");
          assert.equal(events[3].payload.detail, "1. Compare\n2. Patch");
        }

        assert.equal(events[4]?.type, "turn.proposed.delta");
        if (events[4]?.type === "turn.proposed.delta") {
          assert.equal(events[4].turnId, turn.turnId);
          assert.equal(events[4].itemId, "plan-legacy-1");
          assert.equal(events[4].payload.delta, "\n3. Validate");
        }

        assert.equal(events[5]?.type, "turn.proposed.completed");
        if (events[5]?.type === "turn.proposed.completed") {
          assert.equal(events[5].turnId, turn.turnId);
          assert.equal(events[5].itemId, "plan-legacy-1");
          assert.equal(events[5].payload.planMarkdown, "1. Compare\n2. Patch\n3. Validate");
        }
      }),
  );

  it.effect("maps direct Every Code lifecycle notifications into canonical runtime events", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-direct-lifecycle");
      const directTurnId = "turn-direct-1";

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 10).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);

      client.emit("notification", {
        method: "thread/started",
        params: {
          thread: {
            id: "conv-direct-2",
            cwd: "/tmp/direct-thread",
          },
        },
      });
      client.emit("notification", {
        method: "thread/name/updated",
        params: {
          threadId: "conv-direct-2",
          threadName: "Direct lifecycle thread",
        },
      });
      client.emit("notification", {
        method: "turn/started",
        params: {
          threadId: "conv-direct-2",
          turn: {
            id: directTurnId,
            items: [],
            status: "inProgress",
            error: null,
          },
        },
      });
      client.emit("notification", {
        method: "item/started",
        params: {
          threadId: "conv-direct-2",
          turnId: directTurnId,
          item: {
            type: "reasoning",
            id: "reasoning-direct-1",
            summary: ["Compare direct lifecycle streams."],
            content: [],
          },
        },
      });
      client.emit("notification", {
        method: "item/reasoning/summaryTextDelta",
        params: {
          threadId: "conv-direct-2",
          turnId: directTurnId,
          itemId: "reasoning-direct-1",
          delta: "Inspect the v2 notification payloads first.",
          summaryIndex: 0,
        },
      });
      client.emit("notification", {
        method: "item/commandExecution/terminalInteraction",
        params: {
          threadId: "conv-direct-2",
          turnId: directTurnId,
          itemId: "cmd-direct-1",
          processId: "4242",
          stdin: "y\n",
        },
      });
      client.emit("notification", {
        method: "turn/plan/updated",
        params: {
          threadId: "conv-direct-2",
          turnId: directTurnId,
          explanation: null,
          plan: [
            {
              step: "Compare",
              status: "completed",
            },
            {
              step: "Patch",
              status: "inProgress",
            },
          ],
        },
      });
      client.emit("notification", {
        method: "turn/diff/updated",
        params: {
          threadId: "conv-direct-2",
          turnId: directTurnId,
          diff: "@@ -1 +1 @@\n-old\n+new\n",
        },
      });
      client.emit("notification", {
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "conv-direct-2",
          turnId: directTurnId,
          tokenUsage: {
            total: {
              totalTokens: 210,
              inputTokens: 120,
              cachedInputTokens: 25,
              outputTokens: 65,
              reasoningOutputTokens: 20,
            },
            last: {
              totalTokens: 90,
              inputTokens: 40,
              cachedInputTokens: 10,
              outputTokens: 35,
              reasoningOutputTokens: 5,
            },
            modelContextWindow: 200_000,
          },
        },
      });
      client.emit("notification", {
        method: "item/completed",
        params: {
          threadId: "conv-direct-2",
          turnId: directTurnId,
          item: {
            type: "plan",
            id: "plan-direct-1",
            text: "1. Compare\n2. Patch",
          },
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "thread.started");
      if (events[0]?.type === "thread.started") {
        assert.equal(events[0].payload.providerThreadId, "conv-direct-2");
      }

      assert.equal(events[1]?.type, "thread.metadata.updated");
      if (events[1]?.type === "thread.metadata.updated") {
        assert.equal(events[1].payload.name, "Direct lifecycle thread");
      }

      assert.equal(events[2]?.type, "turn.started");
      if (events[2]?.type === "turn.started") {
        assert.equal(events[2].turnId, directTurnId);
      }

      assert.equal(events[3]?.type, "item.started");
      if (events[3]?.type === "item.started") {
        assert.equal(events[3].turnId, directTurnId);
        assert.equal(events[3].itemId, "reasoning-direct-1");
        assert.equal(events[3].payload.itemType, "reasoning");
        assert.equal(events[3].payload.detail, "Compare direct lifecycle streams.");
      }

      assert.equal(events[4]?.type, "content.delta");
      if (events[4]?.type === "content.delta") {
        assert.equal(events[4].turnId, directTurnId);
        assert.equal(events[4].itemId, "reasoning-direct-1");
        assert.equal(events[4].payload.streamKind, "reasoning_summary_text");
        assert.equal(events[4].payload.summaryIndex, 0);
        assert.equal(events[4].payload.delta, "Inspect the v2 notification payloads first.");
      }

      assert.equal(events[5]?.type, "item.updated");
      if (events[5]?.type === "item.updated") {
        assert.equal(events[5].turnId, directTurnId);
        assert.equal(events[5].itemId, "cmd-direct-1");
        assert.equal(events[5].payload.itemType, "command_execution");
        assert.equal(events[5].payload.detail, "y");
      }

      assert.equal(events[6]?.type, "turn.plan.updated");
      if (events[6]?.type === "turn.plan.updated") {
        assert.equal(events[6].turnId, directTurnId);
        assert.equal(events[6].payload.explanation, null);
        assert.deepEqual(events[6].payload.plan, [
          {
            step: "Compare",
            status: "completed",
          },
          {
            step: "Patch",
            status: "inProgress",
          },
        ]);
      }

      assert.equal(events[7]?.type, "turn.diff.updated");
      if (events[7]?.type === "turn.diff.updated") {
        assert.equal(events[7].turnId, directTurnId);
        assert.equal(events[7].payload.unifiedDiff, "@@ -1 +1 @@\n-old\n+new\n");
      }

      assert.equal(events[8]?.type, "thread.token-usage.updated");
      if (events[8]?.type === "thread.token-usage.updated") {
        assert.equal(events[8].turnId, directTurnId);
        assert.deepEqual(events[8].payload.usage, {
          usedTokens: 90,
          totalProcessedTokens: 210,
          maxTokens: 200_000,
          inputTokens: 40,
          cachedInputTokens: 10,
          outputTokens: 35,
          reasoningOutputTokens: 5,
          lastUsedTokens: 90,
          lastInputTokens: 40,
          lastCachedInputTokens: 10,
          lastOutputTokens: 35,
          lastReasoningOutputTokens: 5,
          compactsAutomatically: true,
        });
      }

      assert.equal(events[9]?.type, "turn.proposed.completed");
      if (events[9]?.type === "turn.proposed.completed") {
        assert.equal(events[9].turnId, directTurnId);
        assert.equal(events[9].itemId, "plan-direct-1");
        assert.equal(events[9].payload.planMarkdown, "1. Compare\n2. Patch");
      }

      const sessions = yield* adapter.listSessions();
      const currentSession = sessions.find((session) => session.threadId === threadId);
      assert.ok(currentSession);
      assert.equal(currentSession.cwd, "/tmp/direct-thread");
      assert.deepEqual(currentSession.resumeCursor, {
        conversationId: "conv-direct-2",
        rolloutPath: "/tmp/every-code-rollout.jsonl",
      });
      assert.equal(currentSession.activeTurnId, directTurnId);
    }),
  );

  it.effect(
    "maps Every Code compaction and MCP startup notifications into canonical status events",
    () =>
      Effect.gen(function* () {
        enqueueHappyPathSession();
        const adapter = yield* EveryCodeAdapter;
        const threadId = asThreadId("thread-status-events");

        yield* adapter.startSession({
          provider: "everyCode",
          threadId,
          runtimeMode: "full-access",
        });
        yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

        const eventsFiber = yield* Stream.take(adapter.streamEvents, 3).pipe(
          Stream.runCollect,
          Effect.forkChild,
        );

        const client = mockAppServer.instances[0];
        assert.ok(client);

        client.emit("notification", {
          method: "codex/event/context_compacted",
          params: {
            id: "evt-context-compacted",
            msg: {
              type: "context_compacted",
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/mcp_startup_update",
          params: {
            id: "evt-mcp-startup-update",
            msg: {
              type: "mcp_startup_update",
              server: "filesystem",
              status: "ready",
            },
          },
        });
        client.emit("notification", {
          method: "codex/event/mcp_startup_complete",
          params: {
            id: "evt-mcp-startup-complete",
            msg: {
              type: "mcp_startup_complete",
              ready: ["filesystem"],
              failed: [],
              cancelled: [],
            },
          },
        });

        const events = Array.from(yield* Fiber.join(eventsFiber));
        assert.equal(events[0]?.type, "thread.state.changed");
        if (events[0]?.type === "thread.state.changed") {
          assert.equal(events[0].payload.state, "compacted");
        }

        assert.equal(events[1]?.type, "mcp.status.updated");
        if (events[1]?.type === "mcp.status.updated") {
          assert.deepEqual(events[1].payload.status, {
            type: "mcp_startup_update",
            server: "filesystem",
            status: "ready",
          });
        }

        assert.equal(events[2]?.type, "mcp.status.updated");
        if (events[2]?.type === "mcp.status.updated") {
          assert.deepEqual(events[2].payload.status, {
            type: "mcp_startup_complete",
            ready: ["filesystem"],
            failed: [],
            cancelled: [],
          });
        }
      }),
  );

  it.effect("maps direct Every Code config warnings into canonical config warning events", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-config-warning");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 1).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);

      client.emit("notification", {
        method: "configWarning",
        params: {
          summary: "Missing provider config",
          details: "OpenAI credentials are not configured yet.",
          path: "providers.openai",
          range: {
            start: {
              line: 1,
              character: 1,
            },
            end: {
              line: 1,
              character: 8,
            },
          },
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "config.warning");
      if (events[0]?.type === "config.warning") {
        assert.equal(events[0].payload.summary, "Missing provider config");
        assert.equal(events[0].payload.details, "OpenAI credentials are not configured yet.");
        assert.equal(events[0].payload.path, "providers.openai");
        assert.deepEqual(events[0].payload.range, {
          start: {
            line: 1,
            character: 1,
          },
          end: {
            line: 1,
            character: 8,
          },
        });
      }
    }),
  );

  it.effect("maps raw response and legacy auth direct notifications", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-raw-response-auth");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 4).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);

      client.emit("notification", {
        method: "rawResponseItem/completed",
        params: {
          threadId: "conv-raw-response",
          turnId: "turn-raw-response",
          item: {
            type: "function_call",
            name: "lookup_symbol",
            namespace: "market",
            arguments: '{"ticker":"TTD"}',
            call_id: "raw-call-1",
          },
        },
      });
      client.emit("notification", {
        method: "account/login/completed",
        params: {
          loginId: "login-1",
          success: true,
          error: null,
        },
      });
      client.emit("notification", {
        method: "authStatusChange",
        params: {
          authMethod: "chatgpt",
        },
      });
      client.emit("notification", {
        method: "loginChatGptComplete",
        params: {
          loginId: "login-legacy-1",
          success: false,
          error: "Login expired.",
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "item.completed");
      if (events[0]?.type === "item.completed") {
        assert.equal(events[0].turnId, "turn-raw-response");
        assert.equal(events[0].itemId, "raw-call-1");
        assert.equal(events[0].payload.itemType, "dynamic_tool_call");
        assert.equal(events[0].payload.title, "Tool call");
        assert.equal(events[0].payload.detail, "market.lookup_symbol");
      }

      assert.equal(events[1]?.type, "auth.status");
      if (events[1]?.type === "auth.status") {
        assert.equal(events[1].payload.isAuthenticating, false);
        assert.deepEqual(events[1].payload.output, ["Login completed."]);
      }

      assert.equal(events[2]?.type, "account.updated");
      if (events[2]?.type === "account.updated") {
        assert.deepEqual(events[2].payload.account, {
          authMode: "chatgpt",
        });
      }

      assert.equal(events[3]?.type, "auth.status");
      if (events[3]?.type === "auth.status") {
        assert.equal(events[3].payload.isAuthenticating, false);
        assert.deepEqual(events[3].payload.output, ["ChatGPT login failed."]);
        assert.equal(events[3].payload.error, "Login expired.");
      }
    }),
  );

  it.effect("maps remaining legacy status and tool notifications explicitly", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-legacy-status-events");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "exercise legacy status notifications",
      });

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 7).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);

      client.emit("notification", {
        method: "codex/event/background_event",
        params: {
          id: "evt-background",
          msg: {
            type: "background_event",
            message: "Refreshing tool cache.",
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/thread_rolled_back",
        params: {
          id: "evt-rolled-back",
          msg: {
            type: "thread_rolled_back",
            num_turns: 2,
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/stream_error",
        params: {
          id: "evt-stream-error",
          msg: {
            type: "stream_error",
            message: "Provider stream failed.",
            codex_error_info: null,
            additional_details: "retry exhausted",
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/exec_approval_request",
        params: {
          id: "evt-legacy-approval",
          msg: {
            type: "exec_approval_request",
            turn_id: turn.turnId,
            call_id: "legacy-approval-call-1",
            command: ["echo", "hello"],
            cwd: "/tmp",
            reason: null,
            parsed_cmd: [],
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/raw_response_item",
        params: {
          id: "evt-raw-response-legacy",
          msg: {
            type: "raw_response_item",
            item: {
              type: "custom_tool_call",
              name: "repo_status",
              input: "{}",
              call_id: "legacy-raw-call-1",
            },
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/collab_agent_spawn_begin",
        params: {
          id: "evt-collab-begin",
          msg: {
            type: "collab_agent_spawn_begin",
            call_id: "collab-call-1",
            sender_thread_id: "sender-thread-1",
            prompt: "Inspect the adapter coverage.",
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/collab_agent_spawn_end",
        params: {
          id: "evt-collab-end",
          msg: {
            type: "collab_agent_spawn_end",
            call_id: "collab-call-1",
            sender_thread_id: "sender-thread-1",
            new_thread_id: "spawned-thread-1",
            prompt: "Inspect the adapter coverage.",
            status: {
              completed: "done",
            },
          },
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "runtime.info");
      if (events[0]?.type === "runtime.info") {
        assert.equal(events[0].turnId, turn.turnId);
        assert.equal(events[0].payload.message, "Refreshing tool cache.");
      }

      assert.equal(events[1]?.type, "runtime.info");
      if (events[1]?.type === "runtime.info") {
        assert.equal(events[1].payload.message, "Rolled back 2 user turns.");
      }

      assert.equal(events[2]?.type, "runtime.error");
      if (events[2]?.type === "runtime.error") {
        assert.equal(events[2].payload.message, "Provider stream failed.");
        assert.equal(events[2].payload.class, "provider_error");
      }

      assert.equal(events[3]?.type, "runtime.warning");
      if (events[3]?.type === "runtime.warning") {
        assert.equal(events[3].turnId, turn.turnId);
        assert.equal(events[3].itemId, "legacy-approval-call-1");
        assert.match(events[3].payload.message, /cannot be answered/);
      }

      assert.equal(events[4]?.type, "item.completed");
      if (events[4]?.type === "item.completed") {
        assert.equal(events[4].turnId, turn.turnId);
        assert.equal(events[4].itemId, "legacy-raw-call-1");
        assert.equal(events[4].payload.itemType, "dynamic_tool_call");
        assert.equal(events[4].payload.detail, "repo_status");
      }

      assert.equal(events[5]?.type, "item.started");
      if (events[5]?.type === "item.started") {
        assert.equal(events[5].itemId, "collab-call-1");
        assert.equal(events[5].payload.itemType, "collab_agent_tool_call");
        assert.equal(events[5].payload.title, "Collab agent spawn started");
      }

      assert.equal(events[6]?.type, "item.completed");
      if (events[6]?.type === "item.completed") {
        assert.equal(events[6].itemId, "collab-call-1");
        assert.equal(events[6].payload.itemType, "collab_agent_tool_call");
        assert.equal(events[6].payload.title, "Collab agent spawn completed");
        assert.match(events[6].payload.detail ?? "", /completed: done/);
      }
    }),
  );

  it.effect("maps direct Every Code app-server notifications into canonical runtime events", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-direct-notifications");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const initialSession = (yield* adapter.listSessions()).find(
        (session) => session.threadId === threadId,
      );
      assert.ok(initialSession);
      const initialCwd = initialSession.cwd;

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 5).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);

      client.emit("notification", {
        method: "sessionConfigured",
        params: {
          sessionId: "conv-2",
          model: "gpt-5.4-direct",
          reasoningEffort: null,
          historyLogId: 1,
          historyEntryCount: 2,
          initialMessages: null,
          rolloutPath: "/tmp/direct-rollout.jsonl",
        },
      });
      client.emit("notification", {
        method: "deprecationNotice",
        params: {
          details: "Switch to the app-server OAuth login flow.",
        },
      });
      client.emit("notification", {
        method: "account/updated",
        params: {
          authMode: "chatgpt",
        },
      });
      client.emit("notification", {
        method: "account/rateLimits/updated",
        params: {
          rateLimits: {
            primary: {
              used_percent: 12,
              window_minutes: 60,
              resets_in_seconds: 120,
            },
          },
        },
      });
      client.emit("notification", {
        method: "mcpServer/oauthLogin/completed",
        params: {
          name: "filesystem",
          success: true,
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "session.configured");
      if (events[0]?.type === "session.configured") {
        assert.equal((events[0].payload.config as Record<string, unknown>).model, "gpt-5.4-direct");
      }

      assert.equal(events[1]?.type, "deprecation.notice");
      if (events[1]?.type === "deprecation.notice") {
        assert.equal(events[1].payload.summary, "Deprecation notice");
        assert.equal(events[1].payload.details, "Switch to the app-server OAuth login flow.");
      }

      assert.equal(events[2]?.type, "account.updated");
      if (events[2]?.type === "account.updated") {
        assert.deepEqual(events[2].payload.account, {
          authMode: "chatgpt",
        });
      }

      assert.equal(events[3]?.type, "account.rate-limits.updated");
      if (events[3]?.type === "account.rate-limits.updated") {
        assert.deepEqual(events[3].payload.rateLimits, {
          primary: {
            used_percent: 12,
            window_minutes: 60,
            resets_in_seconds: 120,
          },
        });
      }

      assert.equal(events[4]?.type, "mcp.oauth.completed");
      if (events[4]?.type === "mcp.oauth.completed") {
        assert.equal(events[4].payload.success, true);
        assert.equal(events[4].payload.name, "filesystem");
      }

      const sessions = yield* adapter.listSessions();
      const currentSession = sessions.find((session) => session.threadId === threadId);
      assert.ok(currentSession);
      assert.equal(currentSession.cwd, initialCwd);
      assert.deepEqual(currentSession.resumeCursor, {
        conversationId: "conv-2",
        rolloutPath: "/tmp/direct-rollout.jsonl",
      });

      yield* adapter.sendTurn({
        threadId,
        input: "use the updated conversation id",
      });

      const sendTurnCalls = client.requests.filter(
        (request: { method: string; params: unknown }) => request.method === "sendUserTurn",
      );
      assert.equal(sendTurnCalls.length, 1);
      const sendTurnParams = sendTurnCalls[0]?.params as Record<string, unknown> | undefined;
      assert.equal(sendTurnParams?.conversationId, "conv-2");
      assert.equal(sendTurnParams?.cwd, initialCwd);
    }),
  );

  it.effect("maps direct Every Code warning notifications into canonical runtime problems", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-direct-warnings");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 3).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);

      client.emit("notification", {
        method: "error",
        params: {
          threadId: "conv-direct-warning",
          turnId: "turn-warning",
          willRetry: true,
          error: {
            message: "Transient network failure.",
            codexErrorInfo: null,
            additionalDetails: null,
          },
        },
      });
      client.emit("notification", {
        method: "error",
        params: {
          threadId: "conv-direct-warning",
          turnId: "turn-error",
          willRetry: false,
          error: {
            message: "Provider execution failed.",
            codexErrorInfo: null,
            additionalDetails: null,
          },
        },
      });
      client.emit("notification", {
        method: "windows/worldWritableWarning",
        params: {
          samplePaths: ["C:/Users/example/AppData/Local/Temp"],
          extraCount: 2,
          failedScan: false,
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "runtime.warning");
      if (events[0]?.type === "runtime.warning") {
        assert.equal(events[0].turnId, "turn-warning");
        assert.equal(events[0].payload.message, "Transient network failure.");
        assert.deepEqual(events[0].payload.detail, {
          threadId: "conv-direct-warning",
          turnId: "turn-warning",
          willRetry: true,
          error: {
            message: "Transient network failure.",
            codexErrorInfo: null,
            additionalDetails: null,
          },
        });
      }

      assert.equal(events[1]?.type, "runtime.error");
      if (events[1]?.type === "runtime.error") {
        assert.equal(events[1].turnId, "turn-error");
        assert.equal(events[1].payload.message, "Provider execution failed.");
        assert.equal(events[1].payload.class, "provider_error");
      }

      assert.equal(events[2]?.type, "runtime.warning");
      if (events[2]?.type === "runtime.warning") {
        assert.equal(events[2].payload.message, "Windows world-writable warning");
        assert.deepEqual(events[2].payload.detail, {
          samplePaths: ["C:/Users/example/AppData/Local/Temp"],
          extraCount: 2,
          failedScan: false,
        });
      }
    }),
  );

  it.effect("maps Every Code review mode notifications into canonical review item events", () =>
    Effect.gen(function* () {
      enqueueHappyPathSession();
      const adapter = yield* EveryCodeAdapter;
      const threadId = asThreadId("thread-review-events");

      yield* adapter.startSession({
        provider: "everyCode",
        threadId,
        runtimeMode: "full-access",
      });
      yield* Stream.take(adapter.streamEvents, 4).pipe(Stream.runDrain);

      const turn = yield* adapter.sendTurn({
        threadId,
        input: "review the rollout",
      });

      const eventsFiber = yield* Stream.take(adapter.streamEvents, 2).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );

      const client = mockAppServer.instances[0];
      assert.ok(client);

      client.emit("notification", {
        method: "codex/event/entered_review_mode",
        params: {
          id: "evt-review-entered",
          msg: {
            type: "entered_review_mode",
            target: {
              type: "custom",
              instructions: "Review the staged diff for regressions.",
            },
          },
        },
      });
      client.emit("notification", {
        method: "codex/event/exited_review_mode",
        params: {
          id: "evt-review-exited",
          msg: {
            type: "exited_review_mode",
            review_output: {
              findings: [],
              overall_correctness: "patch_is_correct",
              overall_explanation: "No correctness issues found in the staged diff.",
              overall_confidence_score: 0.91,
            },
          },
        },
      });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "item.completed");
      if (events[0]?.type === "item.completed") {
        assert.equal(events[0].turnId, turn.turnId);
        assert.equal(events[0].payload.itemType, "review_entered");
        assert.equal(events[0].payload.status, "completed");
        assert.equal(events[0].payload.title, "Code review started");
        assert.equal(events[0].payload.detail, "Review the staged diff for regressions.");
      }

      assert.equal(events[1]?.type, "item.completed");
      if (events[1]?.type === "item.completed") {
        assert.equal(events[1].turnId, turn.turnId);
        assert.equal(events[1].payload.itemType, "review_exited");
        assert.equal(events[1].payload.status, "completed");
        assert.equal(events[1].payload.title, "Code review finished");
        assert.equal(events[1].payload.detail, "No correctness issues found in the staged diff.");
      }
    }),
  );
});
